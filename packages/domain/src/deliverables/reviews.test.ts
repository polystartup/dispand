import type { HarnessEvent } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, deliverables, messages, questions, runs, stepRuns, tools } from "../db/schema.ts";
import { REVIEW_WAKE_TEXT } from "../engine/chats.ts";
import { Engine } from "../engine/engine.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { callPlatformTool, type JobIdentity } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { fakeMailbox } from "./fake-mailbox.ts";

// An agent's mail draft, made, read and saved through its tools, and reviewed by its person through the procedures: the
// review request is a Question about one version, answered only on the latest, and closed when the draft is sent or gone.

const SECRET = "SENTINEL-BODY";
const ADDRESS = "client@example.com";
const SUBJECT = "Re: Invoice 114";
const draft = { to: [ADDRESS], subject: SUBJECT, body: `Hello, ${SECRET} one.` };

/** Ada's Job with Clerk, an agent given the workspace's Gmail tool: a conversation of hers, or a button's Job any member reads. Lea is a member. */
async function world(placement: "chat" | "button") {
  const base = await ownerContext();
  const { db, workspaceId } = base;
  const { runnerId } = await runnerWithClis(base, "Runner");
  const engine = new Engine(db, new FakeAdapter(), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const fake = fakeMailbox();
  // Who signed the Gmail tool in: Ada, unless a test says otherwise.
  const signer = { id: base.ownerId };
  // The tool's mailbox, until a test removes it (`box.on = false`).
  const box = { on: true };
  const mailboxOf = async () => (box.on ? { mailbox: fake.mailbox, signer: async () => signer.id } : null);
  const owner = { ...base, engine, mailboxOf };
  const lea = { ...(await personContext(base, "lea", "member")), engine, mailboxOf };
  await db.insert(tools).values({
    id: "tool_mail",
    ownerId: base.ownerId,
    workspaceId,
    name: "Gmail",
    kind: "http",
    url: "https://mcp.example.com/",
    transport: "streamable-http",
    actions: [{ name: "create_draft", description: "", inputSchema: { type: "object" } }],
  });
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: ["tool_mail"] }, { context: owner });
  // Drafts are made without asking, as the catalog's Gmail sets it; a test may set it back.
  const drafting = (permission: "run" | "ask") =>
    call(router.agents.setToolPermission, { agentId: agent.id, toolId: "tool_mail", action: "create_draft", permission }, { context: owner });
  await drafting("run");
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Draft.", config: { kind: "manual", placement } },
    { context: owner },
  );
  const runId = await engine.startJob(trigger.id, base.ownerId);
  const step = async () =>
    (
      await db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
    )[0]!;
  await vi.waitFor(async () => expect((await step()).startDeliveredAt).toBeTruthy());
  let seq = 0;
  const emit = async (event: HarnessEvent) => engine.onHarnessEvent((await step()).sessionId!, event, { runnerId, seq: ++seq });
  const job: JobIdentity = { runId, ownerId: base.ownerId, workspaceId, agentId: agent.id };
  const tool = async (name: string, input: unknown) => {
    const done = await callPlatformTool(owner, job, name, input);
    return done as { ok: boolean; output: Record<string, unknown>; error: string };
  };
  const made = await tool("deliverables_create", { toolId: "tool_mail", ...draft });
  expect(made, JSON.stringify(made)).toMatchObject({ ok: true, output: { version: 1 } });
  const id = made.output.id as string;
  const [row] = await db.select().from(deliverables).where(eq(deliverables.id, id));
  const request = async () => (await db.select().from(questions).where(eq(questions.runId, runId)))[0];
  return { db, engine, fake, signer, owner, lea, job, runId, tool, id, draftId: row!.draftId, emit, request, drafting, box };
}

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => "ok",
    (err: { code?: string }) => err.code,
  );

test("reviews › a Job makes or saves no draft when the tool's Create a draft action asks first: nothing reaches the mailbox", async () => {
  const w = await world("chat");
  await w.drafting("ask");
  const before = JSON.stringify(await w.fake.mailbox.read(w.draftId));
  expect(await w.tool("deliverables_create", { toolId: "tool_mail", ...draft })).toMatchObject({ ok: false, error: expect.stringContaining("asks first") });
  expect(await w.tool("deliverables_save", { id: w.id, base: 1, ...draft, body: "Second." })).toMatchObject({
    ok: false,
    error: expect.stringContaining("asks first"),
  });
  expect(JSON.stringify(await w.fake.mailbox.read(w.draftId))).toBe(before);
  expect(await w.db.$count(deliverables)).toBe(1);
});

test("reviews › the agent drafts, saves and asks; its person answers on the latest version only, and the Job reads the decision and feedback", async () => {
  const w = await world("chat");
  expect(await w.tool("deliverables_save", { id: w.id, base: 1, ...draft, body: "Second." })).toMatchObject({ ok: true, output: { version: 2 } });
  // A save on a version the draft moved past names the latest.
  expect(await w.tool("deliverables_save", { id: w.id, base: 1, ...draft, body: "Stale." })).toMatchObject({
    ok: false,
    error: expect.stringContaining("version is 2"),
  });
  const asked = await w.tool("deliverables_request_review", { id: w.id, version: 2, message: "Please check the amount." });
  expect(asked).toMatchObject({ ok: true });
  // One open request per draft.
  expect(await w.tool("deliverables_request_review", { id: w.id, version: 2 })).toMatchObject({ ok: false, error: expect.stringContaining("version 2") });
  const q = (await w.request())!;
  expect(q).toMatchObject({ status: "pending", kind: "question", addresseeId: w.owner.ownerId, payload: { kind: "confirm-outputs" } });
  // The Inbox finds it marked as a draft's review, and the run's drafts name it: what "Open draft" follows.
  const inbox = (await call(router.questions.list, { status: "pending" }, { context: w.owner })) as unknown as { id: string; draftReview?: true }[];
  expect(inbox.find((i) => i.id === q.id)).toMatchObject({ draftReview: true });
  expect(await call(router.deliverables.ofRun, { runId: w.runId }, { context: w.owner })).toMatchObject([
    { id: w.id, version: 2, editable: true, review: { questionId: q.id, version: 2, state: "open" } },
  ]);

  // The Inbox's generic answer can't answer it: only the draft, on the version read there.
  expect(await codeOf(call(router.questions.answer, { questionId: q.id, answer: { kind: "confirm-outputs", confirmed: true } }, { context: w.owner }))).toBe(
    "BAD_REQUEST",
  );
  // Edited in Gmail meanwhile: version 3, found as the answer reads Gmail, and the answer on version 2 records nothing.
  w.fake.edit(w.draftId, { body: "Edited in Gmail." });
  expect(await codeOf(call(router.deliverables.answerReview, { questionId: q.id, version: 2, decision: "reviewed" }, { context: w.owner }))).toBe("CONFLICT");
  expect((await w.request())!.status).toBe("pending");

  // The agent's turn is over: the answer wakes the conversation, with Dispand's words, never the feedback.
  await w.emit({ type: "cli-session", cliSessionId: "history" });
  await w.emit({ type: "turn-start", turnId: "first", interruptible: true });
  await w.emit({ type: "turn-end", turnId: "first" });
  await call(router.deliverables.answerReview, { questionId: q.id, version: 3, decision: "changes", feedback: "Shorter, please." }, { context: w.owner });
  expect(
    await w.db
      .select({ text: messages.text, result: messages.result })
      .from(messages)
      .where(sql`${messages.runId} = ${w.runId} and ${messages.result}->>'kind' = 'event'`),
  ).toEqual([{ text: REVIEW_WAKE_TEXT, result: { kind: "event", event: "review-answered", deliverableId: w.id } }]);
  const answered = (await w.request())!;
  expect(answered).toMatchObject({ status: "answered", answer: { kind: "confirm-outputs", confirmed: false, feedback: "Shorter, please." } });
  // Tied to the version it was given on.
  const read = await w.tool("deliverables_get", { id: w.id });
  expect(read.output).toMatchObject({
    state: "draft",
    review: null,
    versions: [{ version: 3, madeBy: "mailbox", review: { state: "changes", feedback: "Shorter, please." } }, { version: 2 }, { version: 1 }],
  });
  expect((read.output.versions as { review?: unknown }[])[1]!.review).toBeUndefined();
  const rows = await w.db.select().from(audit).where(eq(audit.resourceId, q.id));
  expect(rows.map((r) => [r.action, r.details])).toEqual([
    ["question.asked", { questionKind: "question", version: 2 }],
    ["question.answered", { questionKind: "question", decision: "rejected", answeredBy: "person", version: 3 }],
  ]);

  // The person's view: the latest first, the caller signs the tool in.
  const view = await call(router.deliverables.get, { id: w.id }, { context: w.owner });
  expect(view).toMatchObject({ isSigner: true, editable: true });
  expect(view.versions[0]).toMatchObject({ version: 3, content: { body: "Edited in Gmail." } });
  expect(await call(router.deliverables.ofRun, { runId: w.runId }, { context: w.owner })).toMatchObject([
    { id: w.id, state: "draft", version: 3, subject: SUBJECT, review: { state: "changes", version: 3 } },
  ]);

  // Lea, a member, can't read Ada's conversation: every procedure says not found, and changes nothing.
  for (const [path, input] of [
    [router.deliverables.ofRun, { runId: w.runId }],
    [router.deliverables.get, { id: w.id }],
    [router.deliverables.save, { id: w.id, base: 3, edit: { ...draft, cc: [], bcc: [], body: "Lea's." } }],
    [router.deliverables.send, { id: w.id, version: 3 }],
    [router.deliverables.answerReview, { questionId: q.id, version: 3, decision: "reviewed" }],
  ] as const)
    expect(await codeOf(call(path as never, input as never, { context: w.lea }))).toBe("NOT_FOUND");
  expect(w.fake.drafts.get(w.draftId)!.content.body).toBe("Edited in Gmail.");

  // No Audit row holds the subject, an address or the body.
  const all = JSON.stringify(await w.db.select().from(audit));
  for (const word of [SECRET, ADDRESS, SUBJECT, "Shorter", "Please check"]) expect(all).not.toContain(word);
});

test("reviews › only the tool's signer saves and sends; a send closes the open request as sent, and only its addressee answers one", async () => {
  const w = await world("button");
  await w.tool("deliverables_request_review", { id: w.id, version: 1 });
  const q = (await w.request())!;
  // Lea reads the button's Job, but the request is Ada's to answer.
  expect(await codeOf(call(router.deliverables.answerReview, { questionId: q.id, version: 1, decision: "reviewed" }, { context: w.lea }))).toBe("NOT_FOUND");
  // Ada signed the tool in: Lea may read the draft, not save or send it.
  const edit = { ...draft, cc: [], bcc: [], body: "Lea's." };
  expect(await codeOf(call(router.deliverables.save, { id: w.id, base: 1, edit }, { context: w.lea }))).toBe("FORBIDDEN");
  expect(await codeOf(call(router.deliverables.send, { id: w.id, version: 1 }, { context: w.lea }))).toBe("FORBIDDEN");
  expect(await call(router.deliverables.get, { id: w.id }, { context: w.lea })).toMatchObject({ isSigner: false, isAddressee: false, signer: { name: "Ada" } });
  expect(await call(router.deliverables.get, { id: w.id }, { context: w.owner })).toMatchObject({ isAddressee: true });
  // Signed in again by Lea: hers to save and send now, and no longer Ada's.
  w.signer.id = "lea";
  expect(await codeOf(call(router.deliverables.save, { id: w.id, base: 1, edit }, { context: w.owner }))).toBe("FORBIDDEN");
  expect(await call(router.deliverables.save, { id: w.id, base: 1, edit }, { context: w.lea })).toEqual({ version: 2 });
  expect(await codeOf(call(router.deliverables.send, { id: w.id, version: 1 }, { context: w.lea }))).toBe("CONFLICT");
  await call(router.deliverables.send, { id: w.id, version: 2 }, { context: w.lea });
  expect(w.fake.sent.map((m) => m.content.body)).toEqual(["Lea's."]);
  expect(await w.request()).toMatchObject({ status: "expired" });
  expect(await w.db.select({ action: audit.action, details: audit.details }).from(audit).where(eq(audit.resourceId, q.id))).toContainEqual({
    action: "question.expired",
    details: { questionKind: "question", version: 1 },
  });
  // The agent never sends: it has no tool for it, and the procedures refuse a Job.
  expect(await w.tool("deliverables_send", { id: w.id, version: 2 })).toMatchObject({ ok: false, error: "Unknown tool" });
});

test("reviews › a draft gone from Gmail closes its request; one that outlives its finished Job is still answered", async () => {
  const w = await world("button");
  await w.tool("deliverables_request_review", { id: w.id, version: 1 });
  // The Job's step completes: its request stays open for its person.
  await w.emit({ type: "result", text: "Drafted." });
  await vi.waitFor(async () => expect((await w.db.select().from(runs).where(eq(runs.id, w.runId)))[0]!.status).toBe("succeeded"));
  expect(await w.request()).toMatchObject({ status: "pending" });
  await call(router.deliverables.answerReview, { questionId: (await w.request())!.id, version: 1, decision: "reviewed" }, { context: w.owner });
  expect(await w.request()).toMatchObject({ status: "answered", answer: { confirmed: true } });

  const v = await world("button");
  await v.tool("deliverables_request_review", { id: v.id, version: 1 });
  v.fake.drafts.delete(v.draftId);
  expect(await call(router.deliverables.get, { id: v.id }, { context: v.owner })).toMatchObject({ state: "gone", review: null });
  expect(await v.request()).toMatchObject({ status: "expired" });
});

test("reviews › an id that isn't the Job's or the person's is not found; a stale version, a mailbox that fails and a removed tool say so", async () => {
  const w = await world("chat");
  for (const [name, input] of [
    ["deliverables_get", { id: "dlv_none" }],
    ["deliverables_save", { id: "dlv_none", base: 1, ...draft }],
    ["deliverables_request_review", { id: "dlv_none", version: 1 }],
  ] as const)
    expect(await w.tool(name, input)).toEqual({ ok: false, error: "Not found" });
  expect(await w.tool("deliverables_request_review", { id: w.id, version: 9 })).toMatchObject({ ok: false, error: expect.stringContaining("version is 1") });
  w.fake.next("unreachable");
  expect(await w.tool("deliverables_create", { toolId: "tool_mail", ...draft })).toMatchObject({ ok: false });
  expect(await codeOf(call(router.deliverables.get, { id: "dlv_none" }, { context: w.owner }))).toBe("NOT_FOUND");
  expect(await codeOf(call(router.deliverables.answerReview, { questionId: "q_none", version: 1, decision: "reviewed" }, { context: w.owner }))).toBe(
    "NOT_FOUND",
  );

  // The tool removed: the draft reads as stored, nobody can save or send it, and the Job is told why.
  w.box.on = false;
  expect(await w.tool("deliverables_get", { id: w.id })).toMatchObject({ ok: true });
  expect(await w.tool("deliverables_save", { id: w.id, base: 1, ...draft, body: "Second." })).toMatchObject({ ok: false });
  expect(await call(router.deliverables.get, { id: w.id }, { context: w.owner })).toMatchObject({ stale: "noTool", signer: null, isSigner: false });
  const edit = { to: [ADDRESS], cc: [], bcc: [], subject: SUBJECT, body: "Mine." };
  expect(await codeOf(call(router.deliverables.save, { id: w.id, base: 1, edit }, { context: w.owner }))).not.toBe("ok");
  expect(await codeOf(call(router.deliverables.send, { id: w.id, version: 1 }, { context: w.owner }))).not.toBe("ok");
  expect(w.fake.sent).toHaveLength(0);
});
