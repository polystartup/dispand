import { call } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { expect, test, vi, onTestFinished } from "vitest";
import { Engine } from "../engine/engine.ts";
import * as routing from "../engine/routing.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import {
  agentEscalations,
  agents,
  chatQueue,
  messages,
  questions,
  runs,
  stepRuns,
  triggers,
  workflowVersions,
  workflows,
  workspaceMembers,
} from "../db/schema.ts";
import { STOPPED } from "../engine/errors.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, secondWorkspace, stemOf } from "../runners/test-support.ts";
import { STATES } from "./conversations.ts";
import { defaultWorkflowDef, type WorkflowDef } from "./model.ts";

async function setup() {
  const owner = await ownerContext();
  const { db, workspaceId, ownerId } = owner;
  const { harnessId } = await harnessIn(db, workspaceId, ownerId);
  const agent = await call(router.agents.create, { name: "Clerk", systemPrompt: "", harnessId }, { context: owner });
  const trigger = await call(
    router.triggers.create,
    { name: "Mail", instructions: "", agentId: agent.id, config: { kind: "manual", placement: "chat" } },
    { context: owner },
  );
  const def: WorkflowDef = {
    trigger: { type: "manual", field: { id: trigger.id, agentId: agent.id, type: "chat", label: "Mail", key: "trigger", prompt: "" } },
    steps: [],
    edges: [],
  };
  const shared = { source: "agent" as const, workspaceId, ownerId, version: 0, agentId: agent.id, triggerId: trigger.id, def };
  const feed = (query?: string) => call(router.runs.conversations, { query }, { context: owner });
  const inState = (state: "paused" | "queued" | "stopped" | "idle" | "waiting" | "completed") =>
    call(router.runs.conversations, { states: [state] }, { context: owner });
  return { owner, db, harnessId, trigger, shared, feed, inState };
}

test("classifies by readership, opens only current chat targets, and reads the saved workflow version", async () => {
  const { owner, db, harnessId, trigger, shared } = await setup();
  const peer = await personContext(owner, "pat", "member");
  const { a, b } = await secondWorkspace(owner);
  const stem = await stemOf(a, harnessId);
  const secondTrigger = await call(
    router.triggers.create,
    { agentId: stem.agentId, name: "Other", instructions: "", config: { kind: "manual", placement: "chat" } },
    { context: a },
  );
  const run = { ...shared, status: "succeeded" as const };
  for (const [id, person, target] of [
    ["my-stem", a, stem],
    ["peer-stem", peer, stem],
    ["extra-stem", a, { agentId: stem.agentId, triggerId: secondTrigger.id }],
  ] as const) {
    await db.insert(runs).values({
      ...run,
      id,
      conversationId: id,
      ownerId: person.ownerId,
      agentId: target.agentId,
      triggerId: target.triggerId,
      def: {
        ...shared.def,
        trigger: { type: "manual", field: { id: target.triggerId, type: "chat", agentId: target.agentId, prompt: "", key: "trigger", label: "Mail" } },
      },
    });
  }
  // The owner's own chat with the Clerk (older: only a search reaches it), the peer's private one, and one the peer shared.
  await db.insert(runs).values([
    { ...run, id: "own", conversationId: "own", createdAt: new Date("2020-01-01") },
    { ...run, id: "private", conversationId: "private", ownerId: peer.ownerId },
    { ...run, id: "shared", conversationId: "shared", ownerId: peer.ownerId, sharedAt: new Date() },
  ]);
  await db.insert(stepRuns).values([
    { id: "own-chat", runId: "own", nodeId: trigger.id, status: "succeeded" },
    { id: "private-chat", runId: "private", nodeId: trigger.id, status: "succeeded" },
    { id: "shared-chat", runId: "shared", nodeId: trigger.id, status: "succeeded" },
    { id: "my-chat", runId: "my-stem", nodeId: stem.triggerId, status: "succeeded" },
    { id: "peer-chat", runId: "peer-stem", nodeId: stem.triggerId, status: "succeeded" },
    { id: "other-chat", runId: "extra-stem", nodeId: secondTrigger.id, status: "succeeded" },
  ]);
  await db.insert(workflows).values({ id: "workflow", ownerId: a.ownerId, workspaceId: a.workspaceId, currentVersion: 2, name: "Dispatch" });
  await db.insert(workflowVersions).values([
    { workflowId: "workflow", version: 1, def: shared.def },
    { workflowId: "workflow", version: 2, def: defaultWorkflowDef("button") },
  ]);
  await db.insert(runs).values(
    [1, 2].map((version) => ({
      id: "legacy" + version,
      // Version 1's trigger is a chat: a conversation.
      conversationId: version === 1 ? "legacy1" : null,
      workflowId: "workflow",
      workspaceId: a.workspaceId,
      ownerId: a.ownerId,
      version,
      status: "succeeded" as const,
    })),
  );
  const list = (context: typeof a | typeof peer, query?: string) => call(router.runs.conversations, { query }, { context });
  expect(await list(a)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "shared", scope: "workspace", shared: true, startedBy: "pat", canContinue: false }),
      expect.objectContaining({ id: "my-stem", scope: "personal", shared: false, startedBy: null, canContinue: true }),
      // In another of Stem's chats: it goes on there, as with any agent.
      expect.objectContaining({ id: "extra-stem", scope: "personal", canContinue: true }),
      expect.objectContaining({ id: "legacy1", scope: "personal", canContinue: false, title: "Mail", agentName: "Clerk" }),
    ]),
  );
  expect((await list(a, "mail")).map((s) => s.id).sort()).toEqual(["extra-stem", "legacy1", "my-stem", "own", "shared"]);
  // Whose it is decides the scope, whatever the agent: the owner's chat with the Clerk is theirs.
  expect(await list(a, "mail")).toEqual(expect.arrayContaining([expect.objectContaining({ id: "own", scope: "personal", canContinue: true })]));
  expect((await list(peer, "mail")).map((s) => [s.id, s.scope, s.canContinue]).sort()).toEqual([
    ["peer-stem", "personal", true],
    ["private", "personal", true],
    ["shared", "personal", true],
  ]);
  // To its own person a shared one says it is, and no name.
  expect(await list(peer, "mail")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "shared", shared: true, startedBy: null }),
      expect.objectContaining({ id: "private", shared: false, startedBy: null }),
    ]),
  );
  // Found by its person's name, as typed: the shared one alone, never a private one, for a colleague or the owner.
  const guest = await personContext(owner, "lou", "member");
  for (const reader of [a, guest]) expect((await list(reader, "PAT")).map((s) => s.id)).toEqual(["shared"]);
  expect((await list(guest)).map((s) => s.id)).toEqual(["shared"]);
  expect((await list(a, "Stem")).map((s) => s.id).sort()).toEqual(["extra-stem", "my-stem"]);
  expect(await list(b, "mail")).toEqual([]);
  await db.update(runs).set({ contentRemovedAt: new Date() }).where(eq(runs.id, "my-stem"));
  expect(await list(a, "mail")).toEqual(expect.arrayContaining([expect.objectContaining({ id: "my-stem", canContinue: false })]));
  await db.delete(triggers).where(eq(triggers.id, trigger.id));
  expect(await list(a, "Clerk")).toEqual(expect.arrayContaining([expect.objectContaining({ id: "shared", canContinue: false, triggerId: null })]));
  await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, peer.ownerId));
  await expect(list(peer, "mail")).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Gone from the workspace, they are named nowhere, and found by no name.
  expect(await list(a, "Clerk")).toEqual(expect.arrayContaining([expect.objectContaining({ id: "shared", startedBy: null })]));
  expect(await list(a, "pat")).toEqual([]);
});

test("a conversation only links to a writable chat when its step still accepts messages or can reopen", async () => {
  const { db, shared, trigger, feed } = await setup();
  const runId = "continue";
  await db.insert(runs).values({ ...shared, id: runId, conversationId: runId, status: "running" });
  const chat = { id: "chat", runId, nodeId: trigger.id };
  const canContinue = async () => (await feed("Clerk"))[0]?.canContinue;
  await db.insert(stepRuns).values({ ...chat, status: "running" });
  expect(await canContinue()).toBe(true);
  await db.update(stepRuns).set({ status: "succeeded" }).where(eq(stepRuns.id, chat.id));
  expect(await canContinue()).toBe(false); // Downstream work is still running.
  await db.update(runs).set({ status: "failed" }).where(eq(runs.id, runId));
  expect(await canContinue()).toBe(false); // The run failed after its chat finished.
  await db.update(stepRuns).set({ status: "failed" }).where(eq(stepRuns.id, chat.id));
  expect(await canContinue()).toBe(true);
  await db.insert(stepRuns).values({ id: "other", runId, nodeId: "downstream", status: "failed", startedAt: new Date() });
  expect(await canContinue()).toBe(false); // Reopening cannot reset another step which already ran.
  await db.update(stepRuns).set({ startedAt: null }).where(eq(stepRuns.id, "other"));
  expect(await canContinue()).toBe(true);
});

test("one decision outranks another, meaningful activity outranks creation, and search includes omitted states", async () => {
  const { db, owner, shared, feed, inState } = await setup();
  const past = new Date("2020-01-01T10:00:00Z");
  const recent = new Date("2020-02-01T10:00:00Z");
  await db.insert(runs).values([
    ...["approve", "ask", "busy", "paused", "idle", "queued"].map((id) => ({
      ...shared,
      id,
      conversationId: id,
      status: "running" as const,
      createdAt: past,
    })),
    ...Array.from({ length: 60 }, (_, i) => ({
      ...shared,
      id: `recent-${i}`,
      conversationId: `recent-${i}`,
      status: "succeeded" as const,
      createdAt: recent,
    })),
    { ...shared, id: "done", conversationId: "done", status: "succeeded", createdAt: recent },
    { ...shared, id: "failed", conversationId: "failed", status: "failed", createdAt: past },
    { ...shared, id: "stopped", conversationId: "stopped", status: "failed", error: STOPPED, createdAt: past },
  ]);
  await db.insert(stepRuns).values(
    ["approve", "ask", "busy", "paused", "idle", "queued", "done"].map((runId) => ({
      id: "step-" + runId,
      nodeId: shared.triggerId,
      runId,
      status: "running" as const,
      working: ["approve", "ask", "busy"].includes(runId),
      queuedAt: runId === "queued" ? past : null,
      queueClass: runId === "queued" ? ("person" as const) : null,
      lastActivityAt: runId === "done" ? new Date("2099-01-01") : null,
    })),
  );
  await db
    .update(stepRuns)
    .set({ pendingAction: { kind: "start", paused: "budget" } })
    .where(eq(stepRuns.runId, "paused"));
  for (const [id, runId, kind] of [
    ["approval", "approve", "approval"],
    ["question1", "approve", "question"],
    ["question2", "ask", "question"],
  ] as const) {
    await db.insert(questions).values({
      id,
      runId,
      stepRunId: "step-" + runId,
      ownerId: owner.ownerId,
      addresseeId: owner.ownerId,
      placement: "notifications",
      kind,
      payload: { kind: "permission", toolName: "edit", input: { message: "private details" }, canAlwaysAllow: false },
      status: "pending",
    });
  }
  expect((await feed()).map((s) => [s.id, s.state]).slice(0, 4)).toEqual([
    ["approve", "approval"],
    ["ask", "question"],
    ["failed", "failed"],
    ["busy", "working"],
  ]);
  expect(await feed()).toHaveLength(10);
  expect(await feed("Clerk")).toHaveLength(10);
  expect(await inState("paused")).toMatchObject([{ id: "paused", state: "paused" }]);
  expect(await call(router.runs.conversations, { states: ["paused"] }, { context: owner })).toMatchObject([{ id: "paused", state: "paused" }]);
  expect(await call(router.runs.conversations, { states: [] }, { context: owner })).toEqual(await feed());
  expect(await inState("queued")).toMatchObject([{ id: "queued", state: "queued" }]);
  expect(await inState("stopped")).toMatchObject([{ id: "stopped", state: "stopped" }]);
  expect(await inState("idle")).toMatchObject([{ id: "idle", state: "idle" }]);
  expect(await feed("private details")).toEqual([]);
  const peer = await personContext(owner, "pat", "member");
  const approvals = (context: typeof owner) => call(router.runs.conversations, { states: ["approval"] }, { context });
  expect(await approvals(owner)).toMatchObject([{ id: "approve", state: "approval" }]);
  // Once shared, a peer reads the run, but someone else's approval never ranks it.
  await db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, "approve"));
  expect(await approvals(peer)).toEqual([]);
  await db.update(questions).set({ status: "answered" });
  await db.update(runs).set({ status: "succeeded" }).where(eq(runs.status, "running"));
  await db.insert(messages).values({
    id: "new-turn",
    runId: "busy",
    stepRunId: "step-busy",
    ownerId: owner.ownerId,
    role: "user",
    text: "   Revisit\n  dispatch",
    createdAt: new Date("2031-01-01"),
  });
  expect((await feed()).map((s) => s.id).slice(0, 2)).toEqual(["failed", "busy"]);
  expect(await feed("Revisit dispatch")).toMatchObject([{ id: "busy", title: "Revisit dispatch" }]);
});

test("an open idle chat with a delivered reply is complete until another turn or downstream work", async () => {
  const { owner, db, trigger, feed } = await setup();
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: owner });
  const [chat] = await db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
  const step = chat!;
  const turn = { ownerId: owner.ownerId, runId, stepRunId: step.id };
  await db
    .update(stepRuns)
    .set({ working: false, turnStatus: "idle", idleSince: new Date(), pendingAction: null, queuedAt: null })
    .where(eq(stepRuns.id, step.id));
  await db.insert(messages).values({ ...turn, id: "reply", role: "assistant", text: "All done" });
  expect(await feed()).toMatchObject([{ id: runId, state: "completed" }]);
  const peer = await personContext(owner, "pat", "member");
  // Shared, the peer reads it.
  await db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, runId));
  const peerFeed = () => call(router.runs.conversations, {}, { context: peer });
  const peerIn = (state: "completed" | "idle") => call(router.runs.conversations, { states: [state] }, { context: peer });
  const visible = await peerFeed();
  const searchHit = await peerIn("completed");
  expect(visible).toMatchObject([{ id: runId, state: "completed" }]);
  expect(searchHit).toEqual(visible);
  await db.insert(chatQueue).values({ ...turn, id: "editable", text: "A private draft" });
  expect(await feed()).toMatchObject([{ id: runId, state: "idle" }]);
  expect(await peerFeed()).toEqual(visible);
  expect(await peerIn("completed")).toEqual(searchHit);
  expect(await peerIn("idle")).toEqual([]);
  await db.delete(chatQueue).where(eq(chatQueue.id, "editable"));
  await db.insert(stepRuns).values({ id: "downstream", runId, nodeId: "after", status: "pending" });
  expect(await feed()).toMatchObject([{ id: runId, state: "idle" }]);
  // No longer completed, it leaves the list of those it is shared with, never its person's.
  expect(await peerFeed()).toEqual([]);
  await db.delete(stepRuns).where(eq(stepRuns.id, "downstream"));
  await db.insert(messages).values({ ...turn, id: "follow-up", role: "user", text: "Continue" });
  expect(await feed()).toMatchObject([{ id: runId, state: "idle" }]);
  await db.update(stepRuns).set({ working: true, turnStatus: "running", idleSince: null }).where(eq(stepRuns.id, step.id));
  expect(await feed()).toMatchObject([{ id: runId, state: "working" }]);
});

test("only executing work counts as Working, including a sessionless local tool step", async () => {
  const { owner, db, shared, feed, inState } = await setup();
  const peer = await personContext(owner, "pat", "member");
  await db.insert(runs).values([
    { ...shared, id: "cloud", conversationId: "cloud", status: "waiting" },
    { ...shared, id: "native", conversationId: "native", status: "running" },
    { ...shared, id: "budget", conversationId: "budget", status: "running" },
    {
      ...shared,
      id: "local",
      conversationId: "local",
      status: "running",
      def: { ...shared.def, steps: [{ id: "send", key: "send", type: "tool", name: "Send", toolId: "mail", action: "send", inputs: [] }] },
    },
  ]);
  await db.insert(stepRuns).values([
    { id: "cloud-step", runId: "cloud", nodeId: shared.triggerId, status: "waiting", sessionId: "cloud-session", turnStatus: "running", working: false },
    {
      id: "paused-step",
      runId: "budget",
      nodeId: shared.triggerId,
      status: "running",
      sessionId: "held-session",
      turnStatus: "running",
      working: false,
      pendingAction: { kind: "resume", paused: "budget" },
    },
    { id: "local-step", runId: "local", nodeId: "send", status: "running", startedAt: new Date() },
    // A native turn-start can expire the approval that released its slot, then resume execution without retaking that slot.
    {
      id: "native-step",
      runId: "native",
      nodeId: shared.triggerId,
      status: "running",
      sessionId: "cli-session",
      runnerId: "native-runner",
      turnStatus: "running",
      working: false,
    },
  ]);
  await db.insert(questions).values({
    id: "pending",
    runId: "cloud",
    stepRunId: "cloud-step",
    ownerId: owner.ownerId,
    addresseeId: peer.ownerId,
    status: "pending",
    kind: "question",
    placement: "notifications",
    payload: { kind: "choice", questions: [] },
  });
  const working = async () => (await feed()).filter(({ state }) => state === "working").map(({ id }) => id);
  expect((await working()).sort()).toEqual(["local", "native"]);
  await db
    .update(stepRuns)
    .set({ pendingAction: { kind: "deliver" } })
    .where(eq(stepRuns.id, "native-step"));
  expect(await working()).toEqual(["local"]);
  expect(await inState("paused")).toMatchObject([{ id: "budget", state: "paused" }]);
  expect(await inState("waiting")).toMatchObject([{ id: "cloud", state: "waiting" }]);
});

async function withEscalation() {
  const { owner, db, shared } = await setup();
  const peer = await personContext(owner, "pat", "member");
  await db.update(agents).set({ escalateMode: "whitelist" }).where(eq(agents.id, shared.agentId));
  await db.insert(agentEscalations).values({ agentId: shared.agentId, userId: peer.ownerId });
  // Shared: the peer it is routed to reads it.
  await db.insert(runs).values({ ...shared, id: "shared", conversationId: "shared", sharedAt: new Date(), status: "running" });
  await db.insert(stepRuns).values({ id: "background", runId: "shared", nodeId: "background", status: "running", working: true });
  await db.insert(questions).values({
    id: "q",
    runId: "shared",
    stepRunId: "background",
    ownerId: peer.ownerId,
    addresseeId: peer.ownerId,
    kind: "question",
    status: "pending",
    placement: "notifications",
    route: { hop: 1, reason: "picked", tried: [peer.ownerId] },
    payload: { kind: "choice", questions: [{ question: "Which?", header: "Choose", options: [{ label: "One" }], multiSelect: false }] },
  });
  const forViewer = (context: typeof owner) => call(router.runs.conversations, {}, { context });
  return { owner, peer, db, shared, forViewer };
}

test("a failed eligibility check or reroute keeps other conversations visible", async () => {
  const { owner, peer, db, shared, forViewer } = await withEscalation();
  expect(await forViewer(peer)).toMatchObject([{ id: "shared", state: "question" }]);
  await db.insert(runs).values({ ...shared, id: "other", conversationId: "other", sharedAt: new Date(), status: "failed" });
  const check = vi.spyOn(routing, "qualifies");
  onTestFinished(() => {
    check.mockRestore();
  });
  check.mockImplementationOnce(async (tx) => {
    await tx.execute(sql`select 1/0`);
    return false;
  });
  // The failure is the owner's to see to: to Pat, one more ended conversation, after the work under way.
  const unrelatedAndWorking = [
    { id: "shared", state: "working" },
    { id: "other", state: "failed" },
  ];
  expect(await forViewer(peer)).toMatchObject(unrelatedAndWorking);
  expect(await forViewer(peer)).toMatchObject([
    { id: "shared", state: "question" },
    { id: "other", state: "failed" },
  ]);
  await db.delete(agentEscalations).where(eq(agentEscalations.userId, peer.ownerId));
  const reassign = vi.spyOn(owner.engine, "checkEscalation").mockRejectedValueOnce(new Error("unavailable"));
  onTestFinished(() => {
    reassign.mockRestore();
  });
  expect(await forViewer(peer)).toMatchObject(unrelatedAndWorking);
  expect(await forViewer(peer)).toMatchObject(unrelatedAndWorking);
  expect(reassign).toHaveBeenCalledTimes(2);
  // In a conversation the question has no next hop: it never reaches the owner, who sees their run working.
  expect(await forViewer(owner)).toMatchObject([
    { id: "other", state: "failed" },
    { id: "shared", state: "working" },
  ]);
});

test.skipIf(!onPostgres)("one snapshot determines both the eligibility of a routed question and its conversation priority", async () => {
  const { peer, db, forViewer } = await withEscalation();
  const qualifies = routing.qualifies;
  // A second connection resolves the decision just after its hop was checked. The running feed sees the state
  // from that check. The next feed sees the new state, without carrying forward a verified decision.
  const check = vi.spyOn(routing, "qualifies").mockImplementationOnce(async (tx, q) => {
    const allowed = await qualifies(tx, q);
    await db.update(questions).set({ status: "answered" }).where(eq(questions.id, "q"));
    return allowed;
  });
  onTestFinished(() => {
    check.mockRestore();
  });
  expect(await forViewer(peer)).toMatchObject([{ id: "shared", state: "question" }]);
  expect(await forViewer(peer)).toMatchObject([{ id: "shared", state: "working" }]);
});

test("without a search, the reader's own older failure and decision still outrank a hundred newer completions, another person's don't; a search reaches older ones", async () => {
  const { owner, db, shared: own, feed } = await setup();
  const peer = await personContext(owner, "pat", "member");
  // All shared: Pat reads them too.
  const shared = { ...own, sharedAt: new Date() };
  const old = new Date("2020-01-01T10:00:00Z");
  await db.insert(runs).values([
    { ...shared, id: "old-failure", conversationId: "old-failure", status: "failed", createdAt: old, finishedAt: old },
    { ...shared, id: "old-decision", conversationId: "old-decision", status: "failed", error: STOPPED, createdAt: old, finishedAt: old },
    {
      ...shared,
      id: "old-success",
      conversationId: "old-success",
      status: "succeeded",
      createdAt: old,
      finishedAt: old,
      agentId: null,
      agentName: "Archivist",
    },
    ...Array.from({ length: 100 }, (_, i) => ({
      ...shared,
      id: `newer-${i}`,
      conversationId: `newer-${i}`,
      status: "succeeded" as const,
      finishedAt: new Date(Date.UTC(2021, 0, 1, 0, i)),
    })),
  ]);
  // A checkpoint's Approval outlives the chat it was in, once stopped.
  await db.insert(questions).values({
    id: "checkpoint",
    runId: "old-decision",
    ownerId: owner.ownerId,
    addresseeId: owner.ownerId,
    placement: "chat",
    kind: "approval",
    payload: { kind: "permission", toolName: "checkpoint", input: {}, canAlwaysAllow: true },
    status: "pending",
  });
  expect((await feed()).map((s) => s.id).slice(0, 3)).toEqual(["old-decision", "old-failure", "newer-99"]);
  expect((await call(router.runs.conversations, {}, { context: peer })).map((s) => s.id)).toEqual(["newer-99", "newer-98", "newer-97"]);
  expect((await feed("Archivist")).map((s) => s.id)).toEqual(["old-success"]);
});

test("a person reads on through all of their own conversations, stopped ones among them; of someone else's, stopped ones push no completed one out", async () => {
  const { owner, db, shared: own, inState } = await setup();
  const peer = await personContext(owner, "pat", "member");
  const shared = { ...own, sharedAt: new Date() };
  const old = new Date("2020-01-01T10:00:00Z");
  await db.insert(runs).values([
    { ...shared, id: "completed", conversationId: "completed", status: "succeeded", createdAt: old, finishedAt: old },
    ...Array.from({ length: 100 }, (_, i) => ({
      ...shared,
      id: `stopped-${i}`,
      conversationId: `stopped-${i}`,
      status: "failed" as const,
      error: STOPPED,
      createdAt: old,
      finishedAt: new Date(Date.UTC(2021, 0, 1, 0, i)),
    })),
  ]);
  const ids = async (context: typeof owner, own?: number) => (await call(router.runs.conversations, { own }, { context })).map((s) => s.id);
  const newest = Array.from({ length: 100 }, (_, i) => `stopped-${99 - i}`);
  expect(await ids(owner)).toEqual(newest.slice(0, 10));
  expect(await ids(owner, 101)).toEqual([...newest, "completed"]);
  expect(await ids(peer)).toEqual(["completed"]);
  expect(await inState("stopped")).toHaveLength(10);
});

test("one conversation is found by its id even when 11 newer ones push it out of the list and the search", async () => {
  const { owner, db, shared, trigger } = await setup();
  const ids = Array.from({ length: 12 }, (_, i) => `same${i}`);
  await db
    .insert(runs)
    .values(
      ids.map((id, i) => ({ ...shared, id, conversationId: id, status: "succeeded" as const, createdAt: new Date(i * 1000), finishedAt: new Date(i * 1000) })),
    );
  await db.insert(stepRuns).values(ids.map((id) => ({ id: `${id}-chat`, runId: id, nodeId: trigger.id, status: "succeeded" as const })));
  const found = (runId: string) => call(router.runs.conversations, { runId }, { context: owner });
  expect(await found("same0")).toMatchObject([{ id: "same0", canContinue: true }]);
  expect(await found("nothing")).toEqual([]);
});

test("a person's conversation stays in every list, whatever state it is left in: its turn stopped before an answer, its run stopped, never sent, paused, failed...", async () => {
  const { owner: base, db, trigger, shared } = await setup();
  const engine = new Engine(db, new FakeAdapter(["interrupt"]), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const owner = { ...base, engine };
  const start = async (text?: string) => {
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: owner });
    if (text) await call(router.runs.sendChat, { runId, text }, { context: owner });
    await engine.idle();
    return runId;
  };
  // The chat's Stop button, before the first answer.
  const interrupted = await start("Sort the receipts");
  const [step] = await db.select().from(stepRuns).where(eq(stepRuns.runId, interrupted));
  const emit = (event: Parameters<Engine["onHarnessEvent"]>[1], seq: number) =>
    engine.onHarnessEvent(step!.sessionId!, event, { runnerId: step!.runnerId!, seq });
  await emit({ type: "turn-start", turnId: "first", interruptible: true }, 1);
  expect(await call(router.runs.interruptChat, { runId: interrupted, turnId: "first" }, { context: owner })).toEqual({ outcome: "requested" });
  await emit({ type: "turn-end", turnId: "first" }, 2);
  // The Job's Stop button.
  const stopped = await start("Draft the invoice");
  await call(router.runs.stop, { runId: stopped }, { context: owner });
  // Its first message refused: nothing was ever said in it.
  const unsent = await start();
  const left = { [interrupted]: "idle", [stopped]: "stopped", [unsent]: "working" } as Record<string, string>;

  // The states a run is left in by what happens outside this page, as the engine writes them.
  const states = {
    approval: { run: "waiting", step: { status: "waiting" } },
    question: { run: "waiting", step: { status: "waiting" } },
    failed: { run: "failed", step: { status: "failed" } },
    working: { run: "running", step: { status: "running", working: true } },
    completed: { run: "succeeded", step: { status: "succeeded" } },
    paused: { run: "running", step: { status: "running", pendingAction: { kind: "start", paused: "budget" } } },
    queued: { run: "running", step: { status: "running", queuedAt: new Date(), queueClass: "person" } },
    waiting: { run: "waiting", step: { status: "waiting" } },
  } as const;
  for (const [state, { run, step }] of Object.entries(states)) {
    await db.insert(runs).values({ ...shared, id: state, conversationId: state, status: run });
    await db.insert(stepRuns).values({ id: `step-${state}`, runId: state, nodeId: trigger.id, ...step });
    left[state] = state;
    if (state !== "approval" && state !== "question") continue;
    await db.insert(questions).values({
      id: `q-${state}`,
      runId: state,
      stepRunId: `step-${state}`,
      ownerId: owner.ownerId,
      addresseeId: owner.ownerId,
      placement: "chat",
      kind: state,
      status: "pending",
      payload: { kind: "permission", toolName: "edit", input: {}, canAlwaysAllow: false },
    });
  }
  // A state added later is left in no list by accident.
  expect([...new Set(Object.values(left))].sort()).toEqual([...STATES].sort());

  const list = async (input: { own?: number; runId?: string; query?: string; states?: (typeof STATES)[number][] }) =>
    Object.fromEntries((await call(router.runs.conversations, input, { context: owner })).map((row) => [row.id, row.state]));
  // The sidebar, once the person has asked for as many.
  expect(await list({ own: 50 })).toEqual(left);
  for (const [id, state] of Object.entries(left)) {
    // The page it opens on, and the search, by its state's word.
    expect(await list({ runId: id }), id).toEqual({ [id]: state });
    expect(await list({ states: [state as (typeof STATES)[number]] }), id).toHaveProperty([id], state);
  }
  // The search, by its first words.
  expect(await list({ query: "receipts" })).toEqual({ [interrupted]: "idle" });
  expect(await list({ query: "invoice" })).toEqual({ [stopped]: "stopped" });
  // Your work, and the agent's chats.
  for (const input of [{ mine: true }, { triggerId: trigger.id, kind: "chat" as const, mine: true }])
    expect((await call(router.runs.list, input, { context: owner })).map((run) => run.id).sort()).toEqual(Object.keys(left).sort());
});

test("Shared by others lists as many of others' shared conversations as `others` asks, never an unshared one", async () => {
  const { owner, db, shared: own } = await setup();
  const peer = await personContext(owner, "pat", "member");
  await db.insert(runs).values([
    ...Array.from({ length: 12 }, (_, i) => ({
      ...own,
      sharedAt: new Date(),
      id: `shared-${i}`,
      conversationId: `shared-${i}`,
      status: "succeeded" as const,
      createdAt: new Date(Date.UTC(2021, 0, 1, 0, i)),
      finishedAt: new Date(Date.UTC(2021, 0, 1, 0, i)),
    })),
    {
      ...own,
      id: "unshared",
      conversationId: "unshared",
      status: "succeeded",
      createdAt: new Date(Date.UTC(2022, 0, 1)),
      finishedAt: new Date(Date.UTC(2022, 0, 1)),
    },
  ]);
  const ids = async (others?: number) => (await call(router.runs.conversations, { others }, { context: peer })).map((s) => s.id);
  const newest = Array.from({ length: 12 }, (_, i) => `shared-${11 - i}`);
  expect(await ids()).toEqual(newest.slice(0, 3));
  expect(await ids(10)).toEqual(newest.slice(0, 10));
  expect(await ids(100)).toEqual(newest);
});

test("an agent's work under way is its running and waiting runs its reader may read, newest first", async () => {
  const { owner, db, shared: own } = await setup();
  const peer = await personContext(owner, "pat", "member");
  const at = (minute: number) => new Date(Date.UTC(2021, 0, 1, 0, minute));
  await db.insert(runs).values([
    { ...own, id: "running", conversationId: "running", status: "running", sharedAt: new Date(), createdAt: at(1) },
    { ...own, id: "waiting", conversationId: "waiting", status: "waiting", sharedAt: new Date(), createdAt: at(2) },
    { ...own, id: "done", conversationId: "done", status: "succeeded", sharedAt: new Date(), createdAt: at(3), finishedAt: at(3) },
    { ...own, id: "unshared", conversationId: "unshared", status: "running", createdAt: at(4) },
  ]);
  const ids = async (context: typeof owner, input: { agentId?: string; underWay?: boolean }) =>
    (await call(router.runs.list, input, { context })).map((r) => r.id);
  expect(await ids(owner, { agentId: own.agentId, underWay: true })).toEqual(["unshared", "waiting", "running"]);
  expect(await ids(owner, { underWay: true })).toEqual(["unshared", "waiting", "running"]);
  expect(await ids(owner, { agentId: own.agentId })).toEqual(["unshared", "done", "waiting", "running"]);
  expect(await ids(peer, { agentId: own.agentId, underWay: true })).toEqual(["waiting", "running"]);
});
