import { type HarnessEvent, STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agentConsults, agents, audit, chatQueue, memories, questions, runners, runs, stepRuns } from "../db/schema.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { jobOfToken, jobTokenOf } from "../platform/token.ts";
import { router } from "../rpc/router.ts";
import { launchedStep, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";

// What a chat's sessions hold and write once its person shared it, or stopped. A session began under what the
// conversation was then (`step_runs.share_version`): until the next message starts a new one, it may still hold their
// private memory and their other conversations, so it writes to no shared memory.

const SECRET = "nightingale";
const entry = (path: string, body: string) => ({ path, name: path, description: "About it", type: "fact", body });

async function setup() {
  const base = await ownerContext();
  const { db, workspaceId, ownerId } = base;
  const { runnerId } = await runnerWithClis(base);
  await db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, runnerId));
  const harness = await call(router.harnesses.create, { name: "Claude", kind: "claude-code", permissionMode: "acceptEdits", runnerId }, { context: base });
  const adapter = new FakeAdapter(["steer", "interrupt"]);
  const engine = new Engine(db, adapter, undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const context = { ...base, engine };
  const agentOf = (name: string) =>
    call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "", selfLearning: ["agent", "workspace"] }, { context });
  const [clerk, expert] = [await agentOf("Clerk"), await agentOf("Expert")];
  await db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, clerk.id));
  await db.insert(agentConsults).values({ agentId: clerk.id, consultedId: expert.id });
  const { id: triggerId } = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Chat", instructions: "Help.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  // What another private conversation with Clerk taught it.
  await call(
    router.memories.write,
    { where: { scope: "person", agentId: clerk.id }, entry: entry("secret.md", `The code name is ${SECRET}.`) as never },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId }, { context });
  const step = async () =>
    (
      await db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.start)))
    )[0]!;
  // The chat's sessions, not those of what it consults.
  const sessions = () => adapter.starts.map(({ start }) => start).filter((start) => start.interactive);
  const started = async (n: number) => {
    await vi.waitFor(() => expect(sessions()).toHaveLength(n));
    const start = sessions()[n - 1]!;
    await vi.waitFor(async () => expect((await step()).startDeliveredAt).toBeInstanceOf(Date));
    return start;
  };
  const first = await started(1);
  let seq = 0;
  const emit = (event: HarnessEvent, sessionId = first.sessionId) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  const turn = async (id: string, text: string, sessionId = first.sessionId) => {
    await emit({ type: "turn-start", turnId: id, interruptible: true }, sessionId);
    await emit({ type: "text", delta: text }, sessionId);
    await emit({ type: "turn-end", turnId: id }, sessionId);
  };
  await emit({ type: "cli-session", cliSessionId: "history" });
  await turn("first", "First answer.");
  const job = (id = runId, agentId = clerk.id): JobIdentity => ({ runId: id, ownerId, workspaceId, agentId });
  const save = (scope: string, path: string, as = job()) => callPlatformTool(context, as, "memory_add", { scope, ...entry(path, "Learned") });
  const saved = async () =>
    (await db.select({ path: memories.path, scope: memories.scope }).from(memories)).filter((m) => m.path !== "secret.md").map((m) => `${m.scope} ${m.path}`);
  const share = (version: number) => call(router.runs.share, { runId, version }, { context });
  const unshare = (version: number) => call(router.runs.unshare, { runId, version }, { context });
  const send = (text: string) => call(router.runs.sendChat, { runId, text }, { context });
  const token = async () => (await db.select({ hash: runs.tokenHash }).from(runs).where(eq(runs.id, runId)))[0]!.hash;
  const queued = () => db.select({ id: chatQueue.id, state: chatQueue.state }).from(chatQueue).where(eq(chatQueue.runId, runId));
  return {
    context,
    db,
    adapter,
    engine,
    runId,
    clerk,
    expert,
    sessions,
    first,
    step,
    started,
    emit,
    turn,
    job,
    save,
    saved,
    share,
    unshare,
    send,
    token,
    queued,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** The chat's next session is a new one, told what the conversation shows and never resumed, its old one ended. */
async function renewed(s: Setup, n: number, text: string) {
  const start = await s.started(n);
  const before = s.sessions()[n - 2]!.sessionId;
  expect(start.sessionId).not.toBe(before);
  expect(start).not.toHaveProperty("resumeCliSessionId");
  expect(start.prompt).toContain("First answer.");
  expect(start.prompt.endsWith(`The owner wrote: ${text}`)).toBe(true);
  expect(s.adapter.stops).toContain(before);
  // Nothing says its agent moved: only who reads the conversation changed.
  expect(await call(router.runs.moved, { runId: s.runId }, { context: s.context })).toBeNull();
  return start;
}

test("shared chats › the session going on keeps saving to its person's private memory; their next message starts one without it, which saves for everyone; and back once they stop", async () => {
  const s = await setup();
  expect(JSON.stringify(s.first)).toContain(SECRET);
  const shared = await s.share(0);
  // The old session: nothing for everyone, whatever it holds; its person's private memory still takes it.
  expect(await s.save("workspace", "early.md")).toMatchObject({
    ok: false,
    error: expect.stringMatching(/^This conversation was private when this session began/),
  });
  expect(await s.save("agent", "early.md")).toMatchObject({ ok: false });
  expect(await s.save("person", "early.md")).toMatchObject({ ok: true });
  // It reads that memory no more: what it says now, everyone reads.
  expect(await callPlatformTool(s.context, s.job(), "memory_read", { scope: "person" })).toEqual({ ok: false, error: "Not found" });

  const token = await s.token();
  await s.send("Second");
  const second = await renewed(s, 2, "Second");
  expect(JSON.stringify(second)).not.toContain(SECRET);
  expect(JSON.stringify(second)).not.toContain("Learned");
  // What the old session was given works no more.
  expect(await s.token()).not.toBe(token);
  expect(await s.save("person", "late.md")).toEqual({
    ok: false,
    error:
      "Only a private conversation writes to the person scope, and this Job isn't in one. What others may read goes to the agent, workspace or table scope.",
  });
  expect(await s.save("workspace", "late.md")).toMatchObject({ ok: true });
  expect(await s.saved()).toEqual(["person early.md", "workspace late.md"]);

  // The same session goes on while nothing changes.
  await s.turn("second", "Second answer.", second.sessionId);
  await s.send("Third");
  await vi.waitFor(() => expect(s.adapter.sent).toContainEqual([second.sessionId, "Third"]));
  await s.turn("third", "Third answer.", second.sessionId);
  expect(s.adapter.starts).toHaveLength(2);

  await s.unshare(shared.version);
  await s.send("Fourth");
  expect(JSON.stringify(await renewed(s, 3, "Fourth"))).toContain(SECRET);
  expect(await s.save("workspace", "again.md")).toMatchObject({ ok: false, error: expect.stringMatching(/^This conversation is private/) });
  expect((await s.db.select().from(audit).where(eq(audit.jobId, s.runId))).filter((r) => r.action === "tool.moved")).toEqual([]);
});

test("shared chats › a call the session before made, still under way once the next one is there, writes for nobody else", async () => {
  const s = await setup();
  const admitted = async () => {
    const [run] = await s.db.select().from(runs).where(eq(runs.id, s.runId));
    return (await jobOfToken(s.db, jobTokenOf(s.context.secrets, run!)!))!;
  };
  const call = await admitted();
  await s.share(0);
  await s.send("Second");
  await renewed(s, 2, "Second");
  const next = await admitted();
  expect(await s.save("workspace", "early.md", call)).toMatchObject({
    ok: false,
    error: expect.stringMatching(/^This conversation was private when this session began/),
  });
  expect(await s.save("workspace", "late.md", next)).toMatchObject({ ok: true });
  expect(await s.saved()).toEqual(["workspace late.md"]);
});

test("shared chats › a chat that is over starts anew too, not from its transcript", async () => {
  const s = await setup();
  await s.emit({ type: "outputs-accepted", values: {} });
  expect((await s.step()).status).toBe("succeeded");
  await s.share(0);
  await s.send("Second");
  expect(JSON.stringify(await renewed(s, 2, "Second"))).not.toContain(SECRET);
  expect(await s.save("workspace", "late.md")).toMatchObject({ ok: true });
});

test("shared chats › shared and stopped before the next message, it still starts anew: what it was told between may have been said for everyone", async () => {
  const s = await setup();
  await s.unshare((await s.share(0)).version);
  await s.send("Second");
  expect(JSON.stringify(await renewed(s, 2, "Second"))).toContain(SECRET);
});

test("shared chats › in the middle of a turn, the sharing cuts nothing: a message waits for the turn's end, never joins it, then starts a new session", async () => {
  const s = await setup();
  await s.emit({ type: "turn-start", turnId: "second", interruptible: true });
  await s.share(0);
  await s.send("Second");
  const [item] = await s.queued();
  expect(item).toMatchObject({ state: "pending" });
  await expect(call(router.runs.steerQueued, { runId: s.runId, queuedId: item!.id }, { context: s.context })).rejects.toMatchObject({
    data: { key: "engine.steerUnavailable" },
  });
  expect(await s.save("workspace", "early.md")).toMatchObject({ ok: false });
  expect(s.adapter.starts).toHaveLength(1);
  await s.emit({ type: "text", delta: "Second answer." });
  await s.emit({ type: "turn-end", turnId: "second" });
  const start = await renewed(s, 2, "Second");
  expect(start.prompt).toContain("Second answer.");
  expect(JSON.stringify(start)).not.toContain(SECRET);
});

test("shared chats › a message waits for a question the old session asked: its answer goes there first", async () => {
  const s = await setup();
  await s.emit({ type: "turn-start", turnId: "second", interruptible: true });
  const payload = { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false } as const;
  await s.emit({ type: "question", questionId: "rq_1", payload });
  await s.emit({ type: "turn-end", turnId: "second" });
  await s.share(0);
  await s.send("Second");
  expect(await s.queued()).toMatchObject([{ state: "pending" }]);
  expect(s.adapter.starts).toHaveLength(1);
  // Nor does a step of its setup done meanwhile wake it.
  expect(await s.engine.wakeChat(s.runId, { kind: "event", event: "signed-in", toolId: "tool", name: "Mail" }, s.context.ownerId)).toBe(false);
  const [q] = await s.db.select().from(questions).where(eq(questions.runnerQuestionId, "rq_1"));
  await call(router.questions.answer, { questionId: q!.id, answer: { kind: "permission", decision: "allow" } }, { context: s.context });
  await vi.waitFor(() => expect(s.adapter.answers.map(([session]) => session)).toEqual([s.first.sessionId]));
  await s.emit({ type: "answer-delivered", questionId: "rq_1" } as never);
  await s.turn("third", "Done.");
  await renewed(s, 2, "Second");
});

test("shared chats › what a session begun before consults writes to no memory; what the next one consults writes for everyone", async () => {
  const s = await setup();
  let asked = 0;
  const consult = async (sessionId: string) => {
    const questionId = `rq_${++asked}`;
    await s.emit({ type: "turn-start", turnId: questionId, interruptible: true }, sessionId);
    await s.emit({ type: "question", questionId, payload: { kind: "consult", agentId: s.expert.id, question: `About ${SECRET}?` } }, sessionId);
    const id = await vi.waitFor(async () => {
      const [q] = await s.db.select({ id: questions.consultRunId }).from(questions).where(eq(questions.runnerQuestionId, questionId));
      if (!q?.id) throw new Error("no consulted Job yet");
      return q.id;
    });
    await launchedStep(s.db, id);
    return s.job(id, s.expert.id);
  };
  const refused = async (job: JobIdentity) => {
    for (const scope of ["workspace", "agent", "person"])
      expect(await s.save(scope, "early.md", job)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/^This question comes from a conversation that was private/),
      });
  };
  // Asked before the sharing, and asked after it by the same session.
  const before = await consult(s.first.sessionId);
  await s.share(0);
  await refused(before);
  await refused(await consult(s.first.sessionId));
  // The next turn gives that consult up.
  await s.turn("third", "Done.");
  await s.send("Second");
  const next = await consult((await renewed(s, 2, "Second")).sessionId);
  expect(await s.save("workspace", "late.md", next)).toMatchObject({ ok: true });
  expect(await s.saved()).toEqual(["workspace late.md"]);
});
