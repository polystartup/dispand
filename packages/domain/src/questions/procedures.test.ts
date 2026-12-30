import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { call } from "@orpc/server";
import { type Answer, type QuestionPayload } from "@dispand/runner-protocol";
import { eq } from "drizzle-orm";
import ts from "@typescript/typescript6";
import { expect, onTestFinished, test, vi } from "vitest";
import { Engine } from "../engine/engine.ts";
import { answerText } from "../engine/answers.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { events, messages, organizationMembers, pollItems, questions, roots, runs, stepRuns, tables, user, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { callOf, match, named, optional, owner, parse, shape, statement, statementOf, where } from "../test-support-source.ts";
import { runnerWithClis, ownerContext, personContext } from "../runners/test-support.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";

/** A run of a one-step workflow whose session asked `payload` (the question is the run's first). */
async function asked(payload: QuestionPayload, chat = false) {
  const base = await ownerContext();
  const { runnerId } = await runnerWithClis(base);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: base });
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context: base });
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context: base });
  await call(
    router.workflows.update,
    {
      id: workflow.id,
      name: "Ship",
      def: {
        trigger: {
          type: "manual",
          field: chat
            ? { id: "n_go", key: "go", type: "chat", label: "Go", agentId: agent.id, prompt: "Ask." }
            : { id: "n_go", key: "go", type: "button", label: "Go" },
        },
        steps: [{ id: "n_note", key: "note", type: "agent", name: "Note", agentId: agent.id, prompt: "Write." }],
        edges: [{ from: "n_go", to: "n_note" }],
      },
    },
    { context: base },
  );
  const adapter = new FakeAdapter();
  const engine = new Engine(base.db, adapter);
  onTestFinished(() => engine.stop());
  const context = { ...base, engine };
  const runId = await engine.startRun(workflow.id);
  const sessionId = adapter.starts[0]!.start.sessionId; // the chat's session when `chat`, else the step's
  await vi.waitFor(async () => {
    const [row] = await base.db.select({ at: stepRuns.startDeliveredAt }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId));
    expect(row!.at).toBeInstanceOf(Date);
  });
  let seq = 0;
  const emit = (event: Parameters<Engine["onHarnessEvent"]>[1]) => engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
  await emit({ type: "question", questionId: "rq_1", payload });
  const [question] = await base.db.select().from(questions).where(eq(questions.runId, runId));
  return { context, adapter, question: question!, sessionId, runId, emit };
}

const choice: QuestionPayload = {
  kind: "choice",
  questions: [
    { question: "Which tone?", header: "Tone", options: [{ label: "Formal" }, { label: "Casual" }], multiSelect: false },
    { question: "Which extras?", header: "Extras", options: [{ label: "Intro" }, { label: "Outro" }], multiSelect: true },
  ],
};

test("list and count show pending questions with their workflow, run and step", async () => {
  const { context, question, runId } = await asked(choice);
  expect(await call(router.questions.count, undefined, { context })).toEqual({ count: 1 });
  const [item] = await call(router.questions.list, { status: "pending" }, { context });
  expect(item).toMatchObject({
    id: question.id,
    status: "pending",
    orphaned: false,
    payload: choice,
    workflow: { name: "Ship" },
    run: { id: runId },
    step: { name: "Note" },
  });
});

test("losing workspace access hides and disables a pending Inbox approval on the same session", async () => {
  const { context, question, adapter } = await asked({ kind: "confirm-outputs", values: {} });
  const abort = new AbortController();
  const stream = await call(router.questions.stream, undefined, { context, signal: abort.signal });
  try {
    expect((await stream.next()).value).toEqual({ count: 1, permissions: expect.any(Array) });
    await context.db.update(organizationMembers).set({ role: "member" }).where(eq(organizationMembers.userId, context.ownerId));
    context.engine.questionChanged(context.workspaceId);
    const denied = { code: "FORBIDDEN" };
    // Behind the workspace gate, a person with no role there finds no workspace at all.
    const gone = { code: "NOT_FOUND" };
    await expect(stream.next()).rejects.toMatchObject(denied);
    await expect(call(router.questions.list, { status: "all" }, { context })).rejects.toMatchObject(gone);
    await expect(call(router.questions.count, undefined, { context })).rejects.toMatchObject(gone);
    await expect(
      call(router.questions.answer, { questionId: question.id, answer: { kind: "confirm-outputs", confirmed: true } }, { context }),
    ).rejects.toMatchObject(gone);
    expect(adapter.answers).toHaveLength(0);
  } finally {
    abort.abort();
    await stream.return?.(undefined);
  }
});

test("a stream wakes for its own workspace's questions, never for another workspace's", async () => {
  const { context, emit } = await asked(choice);
  // A second workspace the owner opens too (they own its organization), with nothing in their Inbox there.
  await context.db.insert(workspaces).values({ id: "sibling", organizationId: context.organizationId });
  const opened = (workspaceId: string) => {
    const headers = new Headers(context.headers);
    headers.set(ORGANIZATION_HEADER, context.organizationId);
    headers.set(WORKSPACE_HEADER, workspaceId);
    return { ...context, headers };
  };
  const abort = new AbortController();
  const own = await call(router.questions.stream, undefined, { context: opened(context.workspaceId), signal: abort.signal });
  const other = await call(router.questions.stream, undefined, { context: opened("sibling"), signal: abort.signal });
  try {
    expect((await own.next()).value).toEqual({ count: 1, permissions: expect.any(Array) });
    expect((await other.next()).value).toEqual({ count: 0, permissions: expect.any(Array) });
    const quiet = other.next();
    await emit({ type: "question", questionId: "rq_2", payload: choice });
    // The run's workspace counts its new question; only then is the other one's silence telling.
    expect((await own.next()).value).toEqual({ count: 2, permissions: expect.any(Array) });
    expect(await Promise.race([quiet.then(() => "woke"), new Promise((resolve) => setTimeout(resolve, 200, "quiet"))])).toBe("quiet");
    // A change of its own wakes it.
    context.engine.questionChanged("sibling");
    expect((await quiet).value).toEqual({ count: 0, permissions: expect.any(Array) });
  } finally {
    abort.abort();
    await own.return?.(undefined);
    await other.return?.(undefined);
  }
});

// Each `questionChanges.publish(` call (what the old line test matched, as tokens: through `?.`, `!`
// and a `#` too), by file, the declaration it is in and its statement, compared by shape (`shape`),
// in source order: a moved, changed, added or removed one fails.
const PUBLISHED: [string, string, string][] = [
  ["engine/engine.ts", "Engine.questionChanged", "this.questionChanges.publish(workspaceId, true);"],
  ["engine/engine.ts", "Engine.questionChanged", "this.questionChanges.publish(ANY_WORKSPACE, true);"],
  // One person's streams alone, when a failure of theirs comes or is acknowledged (`jobs/failures.ts`).
  ["engine/engine.ts", "Engine.attentionChanged", "this.questionChanges.publish(attentionKey(workspaceId, userId), true);"],
  // The push sender alone, as a failure comes or Notifications settings change: it hears no workspace's stream.
  ["engine/engine.ts", "Engine.pushChanged", "this.questionChanges.publish(ANY_WORKSPACE, true);"],
];

test("every question change is published through `questionChanged`, with its workspace", () => {
  const src = join(import.meta.dirname, "..");
  // A name ending as the old text did (`includes`, so `this.#questionChanges` too).
  const changes = (t: ts.Node) => (ts.isIdentifier(t) || ts.isPrivateIdentifier(t)) && t.text.endsWith("questionChanges");
  const sites: string[] = [];
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
    const text = readFileSync(join(src, file), "utf8");
    if (!text.includes("questionChanges")) continue;
    for (const run of match(parse(file, text), [changes, optional("!"), [".", "?."], named("publish"), optional("!"), optional("?."), "("])) {
      const call = callOf(run.find(named("publish"))!);
      const path = call && owner(call)?.path;
      const entry = call && PUBLISHED.find(([f, p, code]) => f === file && p === path && shape(statement(code)) === shape(statementOf(call)));
      sites.push(entry ? entry.join(": ") : `${file}: ${path ?? "?"}: ${(call ? statementOf(call) : run[0]!).getText()} (${where(run[0]!)}, not listed)`);
    }
  }
  expect(sites).toEqual(PUBLISHED.map((entry) => entry.join(": ")));
});

test("second answer is rejected", async () => {
  const { context, adapter, question } = await asked({ kind: "confirm-outputs", values: { a: "1" } });
  const answers: Answer[] = [
    { kind: "confirm-outputs", confirmed: true },
    { kind: "confirm-outputs", confirmed: false },
  ];
  const results = await Promise.allSettled(answers.map((answer) => call(router.questions.answer, { questionId: question.id, answer }, { context })));
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  expect(rejected.reason).toMatchObject({ code: "CONFLICT" });
  await vi.waitFor(() => expect(adapter.answers).toHaveLength(1));
  expect(await call(router.questions.count, undefined, { context })).toEqual({ count: 0 });
});

test("chat questions count, stream and list like the others, and are answerable", async () => {
  const { context, adapter, question } = await asked({ kind: "confirm-outputs", values: {} }, true);
  expect(question.placement).toBe("chat");
  expect(await call(router.questions.count, undefined, { context })).toEqual({ count: 1 });
  const [item] = await call(router.questions.list, { status: "pending" }, { context });
  expect(item).toMatchObject({ id: question.id, placement: "chat" });
  await call(router.questions.answer, { questionId: question.id, answer: { kind: "confirm-outputs", confirmed: true } }, { context });
  await vi.waitFor(() => expect(adapter.answers).toHaveLength(1));
  expect(await call(router.questions.count, undefined, { context })).toEqual({ count: 0 });
});

test("the answer is delivered trimmed", async () => {
  const { context, adapter, question } = await asked(choice);
  await call(
    router.questions.answer,
    { questionId: question.id, answer: { kind: "choice", answers: { "Which tone?": "  Formal ", "Which extras?": [" Intro", "Outro  "] } } },
    { context },
  );
  await vi.waitFor(() => expect(adapter.answers).toHaveLength(1));
  expect(adapter.answers[0]![2]).toEqual({ kind: "choice", answers: { "Which tone?": "Formal", "Which extras?": ["Intro", "Outro"] } });
});

test("choice answers: structure is checked, any text is Other, single versus multi", async () => {
  const { context, adapter, question } = await asked(choice);
  const answer = (answers: Record<string, string | string[]>) =>
    call(router.questions.answer, { questionId: question.id, answer: { kind: "choice", answers } }, { context });

  // A question the payload doesn't ask.
  await expect(answer({ "Which tone?": "Formal", "Which extras?": ["Intro"], "Who?": "me" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  // Every question needs an answer.
  await expect(answer({ "Which tone?": "Formal" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(answer({ "Which tone?": "Formal", "Which extras?": [] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(answer({ "Which tone?": "  ", "Which extras?": ["Intro"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  // multiSelect false refuses two labels.
  await expect(answer({ "Which tone?": ["Formal", "Casual"], "Which extras?": ["Intro"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  // The same label twice is not two choices.
  await expect(answer({ "Which tone?": "Formal", "Which extras?": ["Intro", "Intro"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(adapter.answers).toHaveLength(0);

  // Free text is "Other"; multi-select takes several.
  await answer({ "Which tone?": "Playful, like a pirate", "Which extras?": ["Intro", "Outro"] });
  await vi.waitFor(() => expect(adapter.answers).toHaveLength(1));
  expect(adapter.answers[0]![2]).toEqual({
    kind: "choice",
    answers: { "Which tone?": "Playful, like a pirate", "Which extras?": ["Intro", "Outro"] },
  });
});

test("permission and confirm-outputs answers must fit the question", async () => {
  const noAlways = await asked({ kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false });
  const answerTo = (answer: Answer) => call(router.questions.answer, { questionId: noAlways.question.id, answer }, { context: noAlways.context });
  await expect(answerTo({ kind: "permission", decision: "allow-always" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(answerTo({ kind: "confirm-outputs", confirmed: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await answerTo({ kind: "permission", decision: "deny", message: "Not now" });
  await vi.waitFor(() => expect(noAlways.adapter.answers).toHaveLength(1));

  const always = await asked({ kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: true });
  await call(
    router.questions.answer,
    { questionId: always.question.id, answer: { kind: "permission", decision: "allow-always" } },
    { context: always.context },
  );

  const confirm = await asked({ kind: "confirm-outputs", values: { a: "1" } });
  await expect(
    call(router.questions.answer, { questionId: confirm.question.id, answer: { kind: "permission", decision: "allow" } }, { context: confirm.context }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("an unknown question is NOT_FOUND, an orphaned one is still listed and answerable", async () => {
  const { context, question, sessionId, adapter } = await asked({ kind: "confirm-outputs", values: {} });
  await expect(
    call(router.questions.answer, { questionId: "q_nope", answer: { kind: "confirm-outputs", confirmed: true } }, { context }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });

  await context.db.update(questions).set({ orphaned: true }).where(eq(questions.id, question.id));
  const [item] = await call(router.questions.list, { status: "pending" }, { context });
  expect(item).toMatchObject({ id: question.id, orphaned: true });
  await call(router.questions.answer, { questionId: question.id, answer: { kind: "confirm-outputs", confirmed: true } }, { context });
  // An orphaned question's answer goes as a message to the resumed session.
  await vi.waitFor(() => expect(adapter.sent.map(([id]) => id)).toContain(sessionId));
});

test("stream pushes the pending count: now, then on every change", async () => {
  const { context, question, emit } = await asked({ kind: "confirm-outputs", values: {} });
  const ac = new AbortController();
  const stream = await call(router.questions.stream, undefined, { context, signal: ac.signal });
  const next = async () => (await stream.next()).value;
  expect(await next()).toEqual({ count: 1, permissions: expect.any(Array) });
  await call(router.questions.answer, { questionId: question.id, answer: { kind: "confirm-outputs", confirmed: true } }, { context });
  expect(await next()).toEqual({ count: 0, permissions: expect.any(Array) });
  await emit({ type: "question", questionId: "rq_2", payload: { kind: "confirm-outputs", values: {} } });
  expect(await next()).toEqual({ count: 1, permissions: expect.any(Array) });
  ac.abort();
});

test("an answer too long to deliver as a message is refused before it is recorded", async () => {
  const { context, question, adapter } = await asked({ kind: "confirm-outputs", values: {} });
  await context.db.update(questions).set({ orphaned: true }).where(eq(questions.id, question.id));
  const answer = { kind: "confirm-outputs" as const, confirmed: false, feedback: "x".repeat(200_000) };
  await expect(call(router.questions.answer, { questionId: question.id, answer }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  // Still pending, nothing sent: the owner can answer again, shorter.
  const [row] = await context.db.select().from(questions).where(eq(questions.id, question.id));
  expect(row!.status).toBe("pending");
  expect(adapter.sent).toEqual([]);
  await call(router.questions.answer, { questionId: question.id, answer: { ...answer, feedback: "shorter" } }, { context });
  await vi.waitFor(() => expect(adapter.sent).toHaveLength(1));
});

test("labels that differ only by spaces stay distinct and exact", async () => {
  const spaced: QuestionPayload = {
    kind: "choice",
    questions: [{ question: "Which files?", header: "Files", options: [{ label: "a.txt " }, { label: "a.txt" }], multiSelect: true }],
  };
  const { context, adapter, question } = await asked(spaced);
  await call(router.questions.answer, { questionId: question.id, answer: { kind: "choice", answers: { "Which files?": ["a.txt ", "a.txt"] } } }, { context });
  await vi.waitFor(() => expect(adapter.answers).toHaveLength(1));
  expect(adapter.answers[0]![2]).toEqual({ kind: "choice", answers: { "Which files?": ["a.txt ", "a.txt"] } });
});

test("a Job's question is listed with its agent and is answerable", async () => {
  const { context, adapter } = await asked(choice);
  const [agent] = await call(router.agents.list, undefined, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent!.id, name: "Mail", instructions: "Sort.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const sessionId = adapter.starts[1]!.start.sessionId;
  const [runner] = await call(router.runners.list, undefined, { context });
  await context.engine.onHarnessEvent(
    sessionId,
    { type: "question", questionId: "rq_job", payload: { kind: "confirm-outputs", values: {} } },
    { runnerId: runner!.id, seq: 1 },
  );

  expect(await call(router.questions.count, undefined, { context })).toEqual({ count: 2 });
  const listed = await call(router.questions.list, { status: "pending" }, { context });
  expect(listed).toHaveLength(2);
  const mine = listed.find((q) => q.run.id === runId)!;
  expect(mine).toMatchObject({ workflow: null, agent: { id: agent!.id, name: "Writer" }, step: { name: "Writer" } });
  expect(listed.find((q) => q.run.id !== runId)).toMatchObject({ workflow: { name: "Ship" }, agent: null });
  await call(router.questions.answer, { questionId: mine.id, answer: { kind: "confirm-outputs", confirmed: true } }, { context });
  await context.engine.idle();
  expect(adapter.answers).toEqual([[sessionId, "rq_job", { kind: "confirm-outputs", confirmed: true }]]);
});

// The Inbox: questions and approvals, with who answered.

const permission: QuestionPayload = { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false };
const all = (context: Awaited<ReturnType<typeof asked>>["context"]) => call(router.questions.list, { status: "all" }, { context });

test("a permission is an approval; a choice and a confirmation are questions", async () => {
  const a = await asked(permission);
  expect((await call(router.questions.list, { status: "pending" }, { context: a.context }))[0]).toMatchObject({ kind: "approval" });
  const b = await asked(choice);
  await b.emit({ type: "question", questionId: "rq_2", payload: { kind: "confirm-outputs", values: {} } });
  expect((await call(router.questions.list, { status: "pending" }, { context: b.context })).map((q) => q.kind)).toEqual(["question", "question"]);
});

test("an answer records who gave it and when", async () => {
  const { context, question } = await asked(permission);
  await call(router.questions.answer, { questionId: question.id, answer: { kind: "permission", decision: "allow" } }, { context });
  const [row] = await context.db.select().from(questions).where(eq(questions.id, question.id));
  expect(row).toMatchObject({ status: "answered", answeredBy: { type: "user", userId: context.ownerId } });
  expect(row!.answeredAt).toBeInstanceOf(Date);
  const [item] = await all(context);
  expect(item).toMatchObject({
    id: question.id,
    status: "answered",
    kind: "approval",
    answer: { kind: "permission", decision: "allow" },
    answeredBy: { type: "user", userId: context.ownerId },
  });
  expect(item!.answeredAt).toBeInstanceOf(Date);
});

test("status all lists the open items first, then the done ones; pending lists only the open ones", async () => {
  const { context, question, emit } = await asked(choice);
  await emit({ type: "question", questionId: "rq_2", payload: { kind: "confirm-outputs", values: {} } });
  await emit({ type: "question", questionId: "rq_3", payload: permission });
  await call(
    router.questions.answer,
    { questionId: question.id, answer: { kind: "choice", answers: { "Which tone?": "Formal", "Which extras?": ["Intro"] } } },
    { context },
  );
  const listed = await all(context);
  expect(listed.map((q) => q.status)).toEqual(["pending", "pending", "answered"]);
  expect(listed[2]).toMatchObject({ id: question.id, workflow: { name: "Ship" }, step: { name: "Note" } });
  expect(await call(router.questions.list, { status: "pending" }, { context })).toHaveLength(2);
  // The count is of what waits.
  expect(await call(router.questions.count, undefined, { context })).toEqual({ count: 2 });
});

test("the count is of the owner's open items only: not answered, not expired, not another owner's", async () => {
  const { context, question, emit } = await asked(choice);
  await emit({ type: "question", questionId: "rq_2", payload: { kind: "confirm-outputs", values: {} } });
  await emit({ type: "question", questionId: "rq_3", payload: permission });
  await emit({ type: "question", questionId: "rq_4", payload: permission });
  const rows = await context.db.select().from(questions);
  const byRunnerId = (id: string) => rows.find((q) => q.runnerQuestionId === id)!;
  const count = async () => (await call(router.questions.count, undefined, { context })).count;
  expect(await count()).toBe(4);
  await call(
    router.questions.answer,
    { questionId: question.id, answer: { kind: "choice", answers: { "Which tone?": "Formal", "Which extras?": ["Intro"] } } },
    { context },
  );
  expect(await count()).toBe(3);
  await context.db
    .update(questions)
    .set({ status: "expired" })
    .where(eq(questions.id, byRunnerId("rq_2").id));
  expect(await count()).toBe(2);
  await context.db.insert(user).values({ id: "u_other", name: "Bob", email: "bob@example.com", emailVerified: true });
  await context.db
    .update(questions)
    .set({ ownerId: "u_other", addresseeId: "u_other" })
    .where(eq(questions.id, byRunnerId("rq_3").id));
  expect(await count()).toBe(1);
});

test("every open item is listed, and the 100 latest done ones", async () => {
  const { context, question } = await asked(choice);
  const [row] = await context.db.select().from(questions).where(eq(questions.id, question.id));
  const copies = Array.from({ length: 105 }, (_, i) => ({
    ...row!,
    id: `q_done_${String(i).padStart(3, "0")}`,
    runnerQuestionId: `rq_done_${i}`,
    status: "answered" as const,
    answeredAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
  }));
  const open = Array.from({ length: 120 }, (_, i) => ({ ...row!, id: `q_open_${i}`, runnerQuestionId: `rq_open_${i}` }));
  await context.db.insert(questions).values([...copies, ...open]);
  const listed = await all(context);
  expect(listed.filter((q) => q.status === "pending")).toHaveLength(121);
  const done = listed.filter((q) => q.status === "answered");
  expect(done).toHaveLength(100);
  // The latest answered first; the five oldest are left out.
  expect(done[0]!.id).toBe("q_done_104");
  expect(done.at(-1)!.id).toBe("q_done_005");
});

test("a Job's item names its trigger, and stays listed without one when the trigger is deleted", async () => {
  const { context, adapter } = await asked(choice);
  const [agent] = await call(router.agents.list, undefined, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent!.id, name: "Mail", instructions: "Sort.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const [runner] = await call(router.runners.list, undefined, { context });
  await context.engine.onHarnessEvent(
    adapter.starts[1]!.start.sessionId,
    { type: "question", questionId: "rq_job", payload: permission },
    { runnerId: runner!.id, seq: 1 },
  );
  const mine = async () => (await all(context)).find((q) => q.run.id === runId)!;
  expect(await mine()).toMatchObject({ kind: "approval", agent: { name: "Writer" }, trigger: { id: trigger.id, name: "Mail" }, workflow: null });
  expect((await all(context)).find((q) => q.run.id !== runId)).toMatchObject({ trigger: null });
  await call(router.triggers.delete, { id: trigger.id }, { context });
  expect(await mine()).toMatchObject({ agent: { name: "Writer" }, trigger: null });
});

test("an unattended Job's item says what started it and when, never the item or the row", async () => {
  const { context, adapter } = await asked(choice);
  const [agent] = await call(router.agents.list, undefined, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent!.id, name: "Mail", instructions: "Sort.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const [runner] = await call(router.runners.list, undefined, { context });
  await context.engine.onHarnessEvent(
    adapter.starts[1]!.start.sessionId,
    { type: "question", questionId: "rq_job", payload: permission },
    { runnerId: runner!.id, seq: 1 },
  );
  const cause = async () => (await all(context)).find((q) => q.run.id === runId)!.cause;
  const started = (c: NonNullable<(typeof runs.$inferSelect)["cause"]>) => context.db.update(runs).set({ cause: c }).where(eq(runs.id, runId));
  // Started by hand: nothing to add to the card.
  expect(await cause()).toBeNull();
  await started({ kind: "schedule", scheduledFor: "2026-12-23T09:00:00.000Z", depth: 0 });
  expect(await cause()).toEqual({ kind: "schedule", at: new Date("2026-12-23T09:00:00.000Z") });
  // A trial of the schedule: a person started it, nothing to add either.
  await context.db
    .update(runs)
    .set({ trigger: { type: "schedule", scheduledFor: "2026-12-23T09:00:00.000Z", trial: true } })
    .where(eq(runs.id, runId));
  expect(await cause()).toBeNull();
  // It says it is a trial, so what is approved is known to happen for real.
  expect((await all(context)).find((q) => q.run.id === runId)!.trial).toBe(true);
  await context.db
    .update(runs)
    .set({ trigger: { type: "manual" } })
    .where(eq(runs.id, runId));
  const firstSeen = new Date("2026-01-05T14:02:00.000Z");
  await context.db
    .insert(pollItems)
    .values({ id: "pi_cause", triggerId: trigger.id, itemId: "m_1", content: '{"subject":"Invoice"}', firstSeen, status: "started", runId });
  await started({ kind: "poll", triggerId: trigger.id, itemId: "m_1", depth: 0 });
  expect(await cause()).toEqual({ kind: "poll", at: firstSeen });
  // Found again after its poll restarted: a later item, so the Job's own start stands in.
  await context.db
    .update(pollItems)
    .set({ firstSeen: new Date(Date.now() + 60_000) })
    .where(eq(pollItems.id, "pi_cause"));
  const [made] = await context.db.select({ at: runs.createdAt }).from(runs).where(eq(runs.id, runId));
  expect(await cause()).toEqual({ kind: "poll", at: made!.at });
  const [run] = await context.db.select({ workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, runId));
  await context.db.insert(tables).values({ id: "t_cause", workspaceId: run!.workspaceId, name: "Clients" });
  const changedAt = new Date("2026-12-23T15:30:00.000Z");
  await context.db.insert(events).values({
    id: "ev_cause",
    workspaceId: run!.workspaceId,
    tableId: "t_cause",
    rowId: "r_1",
    operation: "updated",
    changedFieldIds: [],
    before: {},
    after: {},
    actor: { type: "user", userId: "someone" },
    createdAt: changedAt,
  });
  await started({ kind: "event", eventId: "ev_cause", depth: 0 });
  expect(await cause()).toEqual({ kind: "event", at: changedAt, table: "Clients", operation: "updated" });
  // Another Job's end: no table to name.
  await context.db.insert(events).values({
    id: "ev_job",
    workspaceId: run!.workspaceId,
    tableId: "job",
    rowId: "run_other",
    operation: "failed",
    changedFieldIds: [],
    before: {},
    after: {},
    actor: { type: "user", userId: "someone" },
    createdAt: changedAt,
  });
  await started({ kind: "event", eventId: "ev_job", depth: 0 });
  expect(await cause()).toEqual({ kind: "job", at: changedAt, operation: "failed" });
});

test("an allowed CLI command says only whether the answer reached the agent, or that the Job ended first", async () => {
  const { context, question, runId } = await asked(permission);
  const outcome = async () => (await all(context)).find((q) => q.id === question.id)!.outcome;
  // Waiting: nothing came of it yet.
  expect(await outcome()).toBeNull();
  await call(router.questions.answer, { questionId: question.id, answer: { kind: "permission", decision: "allow" } }, { context });
  const at = (deliveredAt: Date | null) => context.db.update(questions).set({ deliveredAt }).where(eq(questions.id, question.id));
  await at(new Date());
  expect(await outcome()).toBe("reached");
  await at(null);
  await context.db.update(runs).set({ status: "failed" }).where(eq(runs.id, runId));
  expect(await outcome()).toBe("ended");
  // A denial says nothing of the sort.
  await context.db
    .update(questions)
    .set({ answer: { kind: "permission", decision: "deny" } })
    .where(eq(questions.id, question.id));
  expect(await outcome()).toBeNull();
});

test("an Approval says what its Job did before asking: the calls that ended and ran, by name, most used first", async () => {
  const { context, question } = await asked(permission);
  const soFar = async () => (await call(router.questions.list, { status: "pending" }, { context })).find((q) => q.id === question.id)!.soFar;
  expect(await soFar()).toEqual({ tools: [], others: 0 });
  const [step] = await context.db.select().from(stepRuns).where(eq(stepRuns.id, question.stepRunId!));
  const at = (seconds: number) => new Date(question.createdAt.getTime() - seconds * 1000);
  const rows: [string, string, number | null, boolean?][] = [
    ["m_1", "Read", 5],
    ["m_2", "Bash", 4],
    ["m_3", "Read", 3],
    ["m_4", "", 2],
    // One of Dispand's own tools, as a CLI calls it; its card is a line of its own, which no session ends.
    ["m_9", "mcp__job__artifact_show", 2],
    ["m_10", "artifact_show", null],
    // Refused by its Approval: it never ran.
    ["m_5", "Edit", 2, true],
    // Still going when it asked: one made beside it, and the call it asks about.
    ["m_6", "Write", null],
    ["m_7", "Bash", null],
    // Ended after it asked: not what led to it.
    ["m_8", "Grep", -5],
  ];
  for (const [id, text, done, denied = false] of rows)
    await context.db.insert(messages).values({
      id,
      runId: question.runId!,
      stepRunId: step!.id,
      role: "tool",
      text,
      createdAt: at(6),
      doneAt: done === null ? null : at(done),
      denied,
    });
  expect(await soFar()).toEqual({
    tools: [
      { name: "Read", count: 2 },
      { name: "artifact_show", count: 1 },
      { name: "Bash", count: 1 },
    ],
    others: 0,
  });
});

test("a call's end is recorded on its line, the oldest of its name first, and a call its Approval refused ends denied", async () => {
  const { context, question, emit } = await asked(permission);
  const lines = async () =>
    (await context.db.select().from(messages).where(eq(messages.runId, question.runId!)).orderBy(messages.position))
      .filter((m) => m.role === "tool")
      .map((m) => [m.text, !!m.doneAt, m.denied]);
  await emit({ type: "tool", name: "Bash", status: "started" });
  await emit({ type: "tool", name: "Read", status: "started" });
  await emit({ type: "tool", name: "Read", status: "started" });
  await call(router.questions.answer, { questionId: question.id, answer: { kind: "permission", decision: "deny" } }, { context });
  await emit({ type: "tool", name: "Bash", status: "done" });
  await emit({ type: "tool", name: "Read", status: "done" });
  expect(await lines()).toEqual([
    ["Bash", true, true],
    ["Read", true, false],
    ["Read", false, false],
  ]);
});

test("an approval asked in words is told back in words to a session that was restarted", () => {
  const payload: QuestionPayload = { kind: "permission", toolName: "request_approval", input: { message: "Send this draft?" }, canAlwaysAllow: false };
  expect(answerText({ payload, answer: { kind: "permission", decision: "allow" } })).toBe("The owner approved your request (“Send this draft?”).");
  expect(answerText({ payload, answer: { kind: "permission", decision: "deny", message: "Not yet." } })).toBe(
    "The owner denied your request (“Send this draft?”): Not yet.",
  );
  // Cut words stay storable, or the request could never be answered.
  const long: QuestionPayload = { ...payload, input: { message: "a".repeat(499) + "😀 and more" } };
  const told = answerText({ payload: long, answer: { kind: "permission", decision: "allow" } });
  expect(told.isWellFormed()).toBe(true);
  expect(told).toContain("a".repeat(499));
  // A tool permission keeps its wording.
  expect(answerText({ payload: permission, answer: { kind: "permission", decision: "allow" } })).toBe("The owner allowed Bash.");
});

test.each(["Bash", "request_approval", "checkpoint", "consult"])("%s without a server offer cannot accept remember", async (toolName) => {
  const s = await asked({ kind: "permission", toolName, input: {}, canAlwaysAllow: true });
  await expect(
    call(router.questions.answer, { questionId: s.question.id, answer: { kind: "permission", decision: "allow", remember: "run" } }, { context: s.context }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(s.adapter.answers).toHaveLength(0);
});

test("remember cannot be smuggled into choice or output-confirmation answers", async () => {
  const s = await asked({ kind: "confirm-outputs", values: {} });
  await expect(
    call(
      router.questions.answer,
      { questionId: s.question.id, answer: { kind: "confirm-outputs", confirmed: true, remember: "run" } as never },
      { context: s.context },
    ),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(s.adapter.answers).toHaveLength(0);
});

test("the history and an agent's inbox list only questions of runs the person may read, a checkpoint's Approval excepted", async () => {
  const context = await ownerContext();
  await personContext(context, "mia", "member");
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  const agent = await call(router.agents.create, { name: "Writer", harnessId: harness.id, systemPrompt: "" }, { context });
  // Mia's chat and the Job it consulted are her conversation; a Job of hers in none is the workspace's.
  const run = (id: string, conversationId?: string) =>
    context.db
      .insert(runs)
      .values({ id, workspaceId: context.workspaceId, ownerId: "mia", source: "agent", version: 1, agentId: agent.id, status: "running", conversationId });
  await run("run_chat", "run_chat");
  await run("run_asked", "run_chat");
  await run("run_job");
  await context.db.insert(roots).values({ id: "root_chat", workspaceId: context.workspaceId, ownerId: "mia", kind: "chat", runId: "run_chat" });
  const done = {
    ownerId: context.ownerId,
    addresseeId: context.ownerId,
    placement: "notifications" as const,
    status: "answered" as const,
    answeredAt: new Date(),
  };
  const outputs: QuestionPayload = { kind: "confirm-outputs", values: {} };
  // Each once received by the owner, before her conversation became hers alone.
  await context.db.insert(questions).values([
    { id: "q_chat", runId: "run_chat", kind: "question", payload: outputs, ...done },
    { id: "q_asked", runId: "run_asked", kind: "question", payload: outputs, ...done },
    { id: "q_job", runId: "run_job", kind: "question", payload: outputs, ...done },
    { id: "q_checkpoint", runId: "run_chat", rootId: "root_chat", kind: "approval", payload: { ...permission, toolName: "checkpoint" }, ...done },
  ]);
  const consult = { kind: "consult" as const, placement: "chat" as const, status: "pending" as const, payload: outputs, addresseeAgentId: agent.id };
  await context.db.insert(questions).values([
    { id: "q_consult_chat", runId: "run_chat", ...consult },
    { id: "q_consult_job", runId: "run_job", ...consult },
    // Answered: the agent's history, where a checkpoint's exception gives no consult, whatever names its root.
    { id: "q_answered_chat", runId: "run_chat", ...consult, status: "answered", answeredAt: new Date() },
    { id: "q_answered_asked", runId: "run_asked", ...consult, status: "answered", answeredAt: new Date() },
    { id: "q_answered_root", runId: "run_chat", rootId: "root_chat", ...consult, status: "answered", answeredAt: new Date() },
    { id: "q_answered_job", runId: "run_job", ...consult, status: "answered", answeredAt: new Date() },
  ]);
  expect((await all(context as never)).map((q) => q.id).sort()).toEqual(["q_checkpoint", "q_job"]);
  expect((await call(router.questions.list, { status: "all", agentId: agent.id }, { context })).map((q) => q.id)).toEqual(["q_consult_job", "q_answered_job"]);
});
