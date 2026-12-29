import { randomBytes } from "node:crypto";
import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { stored, storedText } from "../messages/index.ts";
import { agents, audit, questions, runs, toolEffects, tools, user } from "../db/schema.ts";
import type { JobIdentity } from "../platform/call.ts";
import { SETTLE_CALL } from "../platform/tools.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext } from "../runners/test-support.ts";
import { UNANSWERED } from "./errors.ts";
import { askAboutEffect, cutCallId, cutCallText, OPTIONS, settleFromAnswer } from "./effect-settling.ts";
import { questionView } from "../engine/views.ts";
import { InstalledTools, reopenCalls } from "./executor.ts";
import { OWNER_AWAY } from "./effects.ts";
import { sealState } from "./oauth-store.ts";
import { targetMark } from "./store.ts";
import { createSecretBox } from "../secrets.ts";
import { startFakeMcp, type FakeMcp } from "./test-server.ts";

const servers: FakeMcp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const ARGS = { to: "ada@example.com", subject: "Salary review" };

/**
 * A Job of the workspace's person and their agent, going on (a workflow run's, whose session has no tools of Dispand's, with
 * `workflow`), with a tool whose `send_mail` loses its answer while `lose` is set (its server says it couldn't confirm) and is
 * carried out otherwise; `sent` counts the calls that reached it.
 */
async function setup({ workflow = false } = {}) {
  const context = await ownerContext();
  const state: { lose: boolean; sent: number; gate?: Promise<void> } = { lose: true, sent: 0 };
  const server = await startFakeMcp([
    {
      name: "send_mail",
      inputSchema: { type: "object", properties: { to: { type: "string" }, subject: { type: "string" } } },
      call: async () => {
        state.sent++;
        await state.gate;
        return state.lose
          ? { content: [{ type: "text", text: "Couldn't confirm: it may have been sent." }], isError: true, _meta: { [UNANSWERED]: true } }
          : { content: [{ type: "text", text: "Sent." }] };
      },
    },
  ]);
  servers.push(server);
  const tool = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const runId = `run_${randomBytes(6).toString("hex")}`;
  const { harnessId } = await harnessIn(context.db, context.workspaceId, context.ownerId);
  const agentId = `agent_${randomBytes(4).toString("hex")}`;
  await context.db
    .insert(agents)
    .values({ id: agentId, workspaceId: context.workspaceId, ownerId: context.ownerId, harnessId, name: "Clerk", systemPrompt: "" });
  await context.db.insert(runs).values({
    id: runId,
    workspaceId: context.workspaceId,
    ownerId: context.ownerId,
    version: 1,
    status: "running",
    cause: { kind: "user", depth: 0 },
    ...(workflow ? {} : { source: "agent", agentId }),
  });
  const installed = new InstalledTools(context.db, context.secrets, context.tools, () => {}, { connection: "proc_1" });
  const send = async (args: Record<string, unknown> = ARGS, callId?: string, stepRunId?: string) =>
    installed.call((await installed.find(context.workspaceId, tool.id))!, { runId, agentId: null }, "send_mail", args, {
      signal: new AbortController().signal,
      ...(callId ? { callId } : {}),
      ...(stepRunId ? { stepRunId } : {}),
    });
  const job: JobIdentity = { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId };
  const settle = (id: string, outcome: "happened" | "didNotHappen" | "cannotTell") => SETTLE_CALL.run!(context, job, { id, outcome }, {} as never);
  const effect = async (id: string) => (await context.db.select().from(toolEffects).where(eq(toolEffects.id, id)))[0]!;
  const question = async (id: string) =>
    (
      await context.db
        .select()
        .from(questions)
        .where(eq(questions.id, (await effect(id)).questionId!))
    )[0]!;
  const answer = async (id: string, label: string) => {
    const q = await question(id);
    if (q.payload.kind !== "choice") throw new Error("not a choice");
    await call(router.questions.answer, { questionId: q.id, answer: { kind: "choice", answers: { [q.payload.questions[0]!.question]: label } } }, { context });
  };
  return { context, state, tool, runId, send, settle, effect, question, answer };
}

/** The one question a choice asks. */
const choiceOf = (q: { payload: { kind: string } }) => (q.payload as unknown as { questions: { question: string }[] }).questions[0]!.question;

/** The call's words for the agent, refused or answered. */
const said = (called: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["send"]>>) =>
  called.ok ? called.result.text : ((storedText(called.error) as { text?: string }).text ?? "");

test("a call whose answer was lost still refuses the same call once its tool lists the action as read-only", async () => {
  const s = await setup();
  const id = (await s.send()).uncertain!;
  const [row] = await s.context.db.select({ actions: tools.actions }).from(tools).where(eq(tools.id, s.tool.id));
  const actions = row!.actions.map((a) => (a.name === "send_mail" ? { ...a, readOnly: true as const } : a));
  await s.context.db.update(tools).set({ actions }).where(eq(tools.id, s.tool.id));
  const again = await s.send();
  expect(said(again)).toContain(id);
  expect(s.state.sent).toBe(1);
  // And no record is made of a call that goes out read-only.
  await s.send({ ...ARGS, subject: "Other" });
  expect(s.state.sent).toBe(2);
  expect(await s.context.db.select().from(toolEffects).where(eq(toolEffects.runId, s.runId))).toHaveLength(1);
});

test("a call fingerprinted under a secret key since rotated refuses every call of its action until its agent settles it", async () => {
  const s = await setup();
  const id = (await s.send()).uncertain!;
  await s.context.db.update(toolEffects).set({ inputHash: "oldkey00:abc" }).where(eq(toolEffects.id, id));
  const refused = await s.send({ ...ARGS, subject: "Another" });
  expect(said(refused)).toContain(id);
  expect(s.state.sent).toBe(1);
});

test("a call a workspace's move brought, unsettled, refuses every call of its action until its agent settles it", async () => {
  const s = await setup();
  const { workspaceId } = s.context;
  const at = new Date();
  await s.context.db.insert(toolEffects).values({
    ...{ id: "eff_moved", workspaceId, runId: s.runId, toolId: s.tool.id, action: "send_mail", inputHash: "" },
    ...{ state: "declined", settledBy: "nobody", startedAt: at, settledAt: at },
  });
  const refused = await s.send({ ...ARGS, subject: "Another" });
  expect(refused.ok).toBe(false);
  expect(said(refused)).toContain("eff_moved");
  expect(s.state.sent).toBe(0);
  expect(await s.settle("eff_moved", "happened")).toMatchObject({ ok: true });
  expect((await s.send({ ...ARGS, subject: "Another" })).ok).toBe(true);
});

test("a stopping server waits for a tool call under way in this process, a CLI session's too, until it is answered", async () => {
  const s = await setup();
  s.state.lose = false;
  let release!: () => void;
  s.state.gate = new Promise<void>((resolve) => (release = resolve));
  const sent = s.send();
  await vi.waitFor(() => expect(s.state.sent).toBe(1));
  let drained = false;
  const drain = s.context.engine.drain(new Date(Date.now() + 60_000)).then(() => (drained = true));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(drained).toBe(false);
  release();
  expect((await sent).ok).toBe(true);
  await drain;

  // One that starts while the engine's own drain is still open (a Tool step's call, held here) is waited for too.
  let releaseStep!: () => void;
  const stepHeld = new Promise<void>((resolve) => (releaseStep = resolve));
  const engine = s.context.engine as unknown as { tools: { drain(): Promise<void> } };
  engine.tools.drain = () => stepHeld;
  let laterDrained = false;
  const later = s.context.engine.drain(new Date(Date.now() + 60_000)).then(() => (laterDrained = true));
  s.state.gate = new Promise<void>((resolve) => (release = resolve));
  const late = s.send({ ...ARGS, subject: "Later" });
  await vi.waitFor(() => expect(s.state.sent).toBe(2));
  releaseStep();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(laterDrained).toBe(false);
  release();
  await late;
  await later;
});

test("a call still under way past a stopping server's deadline is answered as one whose outcome is unknown, and recorded so, before the server closes", async () => {
  const s = await setup();
  s.state.lose = false;
  let release!: () => void;
  s.state.gate = new Promise<void>((resolve) => (release = resolve));
  const sent = s.send();
  await vi.waitFor(() => expect(s.state.sent).toBe(1));
  await s.context.engine.drain(new Date(Date.now() + 50));
  const called = await sent;
  expect(called.ok).toBe(false);
  expect(called.uncertain).toMatch(/^eff_/);
  expect((await s.effect(called.uncertain!)).state).toBe("uncertain");
  // Its server's answer, come later, changes nothing of it.
  release();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect((await s.effect(called.uncertain!)).state).toBe("uncertain");
  // One asked for after the cut isn't made: the server closes. Nor after a last drain that had nothing to cut.
  reopenCalls();
  await s.context.engine.drain(new Date(Date.now() + 60_000), { last: true });
  onTestFinished(reopenCalls);
  const after = await s.send({ ...ARGS, subject: "After" });
  expect(after).toMatchObject({ ok: false });
  expect(after.uncertain).toBeUndefined();
  expect(s.state.sent).toBe(1);
});

test("a call whose answer was lost refuses the same call, not another; the agent's check frees it, and 'didn't happen' lets it out once", async () => {
  const s = await setup();
  const first = await s.send();
  expect(first.uncertain).toMatch(/^eff_/);
  const id = first.uncertain!;
  // The same call isn't sent again: the agent is told why and how to settle it.
  const again = await s.send();
  expect(again.ok).toBe(false);
  expect(said(again)).toContain(`settle_call with id "${id}"`);
  expect(s.state.sent).toBe(1);
  // Another call goes out.
  await s.send({ ...ARGS, subject: "Other" });
  expect(s.state.sent).toBe(2);
  // Checked and found not to have happened: it goes out once more, and is refused again once its answer is lost again.
  expect(await s.settle(id, "didNotHappen")).toMatchObject({ ok: true });
  expect(await s.effect(id)).toMatchObject({ state: "notHappened", settledBy: "agent" });
  const redo = await s.send();
  expect(s.state.sent).toBe(3);
  expect((await s.send()).ok).toBe(false);
  expect(s.state.sent).toBe(3);
  // Checked and found to have happened: never blocked once settled (the agent decides).
  expect(await s.settle(redo.uncertain!, "happened")).toMatchObject({ ok: true });
  s.state.lose = false;
  expect((await s.send()).ok).toBe(true);
  expect(s.state.sent).toBe(4);
  // Settled once: a second word changes nothing.
  expect(await s.settle(id, "happened")).toMatchObject({ ok: false, error: expect.stringContaining("Already settled") });
  // Each settled call has its Audit row: the tool, the action, the outcome and who said so, never the input.
  const rows = await s.context.db.select().from(audit).where(eq(audit.action, "tool.settled"));
  expect(rows.map((r) => r.details)).toEqual([
    { toolId: s.tool.id, toolName: "Mail", action: "send_mail", outcome: "not_happened", answeredBy: "agent" },
    { toolId: s.tool.id, toolName: "Mail", action: "send_mail", outcome: "happened", answeredBy: "agent" },
  ]);
  expect(JSON.stringify(rows)).not.toContain("ada@example.com");
  // Only a call of its own Job.
  expect(await s.settle("eff_other", "happened")).toMatchObject({ ok: false });
});

test("the agent that can't tell asks a person: 'do it again' frees one call, 'don't do it again' keeps refusing, whatever the agent says", async () => {
  const s = await setup();
  const id = (await s.send()).uncertain!;
  expect(await s.settle(id, "cannotTell")).toMatchObject({ ok: true });
  const q = await s.question(id);
  expect(q).toMatchObject({ kind: "question", apart: true, addresseeId: s.context.ownerId, status: "pending" });
  expect(q.answerBy).toBeTruthy();
  // The Job page's line says so, and so does the refusal.
  expect((await call(router.runs.get, { runId: s.runId }, { context: s.context })).uncertain).toMatchObject([{ id, asked: true }]);
  expect(said(await s.send())).toContain("A person was asked");
  // Its Question ended (its run stopped, say): nobody is said to be asked any more.
  await s.context.db.update(questions).set({ status: "expired" }).where(eq(questions.id, q.id));
  expect((await call(router.runs.get, { runId: s.runId }, { context: s.context })).uncertain).toEqual([expect.not.objectContaining({ asked: true })]);
  await s.context.db.update(questions).set({ status: "pending" }).where(eq(questions.id, q.id));
  // Words of their own (the form's Other) settle nothing: the call stays unknown, and they are asked again.
  await s.answer(id, "I checked, please retry");
  expect(await s.effect(id)).toMatchObject({ state: "uncertain" });
  expect(await s.question(id)).toMatchObject({ status: "pending", addresseeId: s.context.ownerId });
  expect((await s.question(id)).id).not.toBe(q.id);
  await s.answer(id, OPTIONS.notHappened);
  expect(await s.effect(id)).toMatchObject({ state: "notHappened", settledBy: s.context.ownerId });
  // Their word lets the call go once more: its Audit row names them.
  const [byPerson] = await s.context.db.select().from(audit).where(eq(audit.action, "tool.settled"));
  expect(byPerson).toMatchObject({ actor: { type: "user", userId: s.context.ownerId }, details: expect.objectContaining({ answeredBy: "user" }) });
  const redo = await s.send();
  expect(s.state.sent).toBe(2);
  // Once more lost, and a person says not to: refused, whatever the agent says after.
  await s.settle(redo.uncertain!, "cannotTell");
  await s.answer(redo.uncertain!, OPTIONS.declined);
  expect(said(await s.send())).toContain("a person chose not to make this same call again");
  expect(await s.settle(redo.uncertain!, "didNotHappen")).toMatchObject({ ok: false });
  expect(s.state.sent).toBe(2);
});

test("the agent that checks after asking settles it itself: the person's Question ends", async () => {
  const s = await setup();
  const id = (await s.send()).uncertain!;
  await s.settle(id, "cannotTell");
  expect(await s.settle(id, "didNotHappen")).toMatchObject({ ok: true });
  expect(await s.question(id)).toMatchObject({ status: "expired" });
  await s.send();
  expect(s.state.sent).toBe(2);
});

test("with nobody left to answer, the call isn't made again, and what the agent finds out since still frees it", async () => {
  const s = await setup();
  const id = (await s.send()).uncertain!;
  await s.settle(id, "cannotTell");
  // Every hop lapses unanswered: it moves on along the Job's chain, then is settled by nobody.
  const later = new Date(Date.now() + 365 * 24 * 3600_000);
  for (let i = 0; i < 5 && (await s.question(id)).status === "pending"; i++) await s.context.engine.sweepEscalations(later);
  expect(await s.question(id)).toMatchObject({ status: "answered", answeredBy: { type: "nobody" } });
  expect(await s.effect(id)).toMatchObject({ state: "declined", settledBy: "nobody" });
  expect(said(await s.send())).toContain("chose not to make this same call again");
  expect(await s.settle(id, "didNotHappen")).toMatchObject({ ok: true });
  await s.send();
  expect(s.state.sent).toBe(2);
});

test("a tool removed since: the agent and the person still settle its calls from the record", async () => {
  const s = await setup();
  const mine = (await s.send()).uncertain!;
  const theirs = (await s.send({ ...ARGS, subject: "Other" })).uncertain!;
  await s.settle(theirs, "cannotTell");
  await call(router.tools.delete, { id: s.tool.id }, { context: s.context });
  expect(await s.settle(mine, "happened")).toMatchObject({ ok: true });
  await s.answer(theirs, OPTIONS.happened);
  expect(await s.effect(theirs)).toMatchObject({ state: "happened" });
  expect((await call(router.runs.get, { runId: s.runId }, { context: s.context })).uncertain).toBeUndefined();
});

test("a cut cloud call's answer reads its record: carried out, unknown with its id, or nothing to say", async () => {
  const s = await setup();
  s.state.lose = false;
  await s.send(ARGS, cutCallId("ses_1", "call_done"));
  expect(await cutCallText(s.context.db, cutCallId("ses_1", "call_done"))).toMatch(/it happened/);
  s.state.lose = true;
  const id = (await s.send({ ...ARGS, subject: "Other" }, cutCallId("ses_1", "call_lost"))).uncertain!;
  expect(await cutCallText(s.context.db, cutCallId("ses_1", "call_lost"))).toContain(`settle_call with id "${id}"`);
  // Still `calling`: its process is gone, so it is unknown now, and settled like any other.
  await s.context.db
    .update(toolEffects)
    .set({ state: "calling", callId: cutCallId("ses_1", "call_cut") })
    .where(eq(toolEffects.id, id));
  expect(await cutCallText(s.context.db, cutCallId("ses_1", "call_cut"))).toContain(id);
  expect(await s.effect(id)).toMatchObject({ state: "uncertain" });
  expect(await cutCallText(s.context.db, cutCallId("ses_1", "call_none"))).toBeNull();
  // An error answer: never said not to have happened, as a service may act, then fail.
  await s.context.db
    .update(toolEffects)
    .set({ state: "failed", callId: cutCallId("ses_1", "call_failed") })
    .where(eq(toolEffects.id, id));
  const failed = await cutCallText(s.context.db, cutCallId("ses_1", "call_failed"));
  expect(failed).toContain("read the service before making it again");
  expect(failed).not.toContain("didn't happen");
  // Made with a person's private account: its outcome isn't told where the conversation may have been shared since.
  await s.context.db.update(toolEffects).set({ ownUserId: s.context.ownerId }).where(eq(toolEffects.id, id));
  expect(await cutCallText(s.context.db, cutCallId("ses_1", "call_failed"))).toBeNull();
  expect(
    await s.context.db
      .select()
      .from(toolEffects)
      .where(and(eq(toolEffects.runId, s.runId), eq(toolEffects.state, "calling"))),
  ).toEqual([]);
});

test("a workflow run's agent, which has no settle_call, has its person asked at once; their answer frees the call", async () => {
  const s = await setup({ workflow: true });
  const first = await s.send();
  expect(first).toMatchObject({ askedFor: "person" });
  expect(await s.question(first.uncertain!)).toMatchObject({ kind: "question", apart: true, status: "pending" });
  expect(said(await s.send())).toContain("A person was asked");
  await s.answer(first.uncertain!, OPTIONS.notHappened);
  await s.send();
  expect(s.state.sent).toBe(2);
});

test("an open Job page's line follows: a call whose answer is lost appears, and goes once settled", async () => {
  const s = await setup();
  const events = (await call(router.runs.stream, { runId: s.runId }, { context: s.context })) as AsyncGenerator<{ type: string; uncertain?: unknown[] }>;
  try {
    expect((await events.next()).value).toMatchObject({ type: "snapshot" });
    const id = (await s.send()).uncertain!;
    // The stream reads the line again for its reader: published by the engine the endpoint uses.
    s.context.engine.effectsChanged(s.runId);
    expect((await events.next()).value).toEqual({ type: "effects", uncertain: [expect.objectContaining({ id, tool: "Mail", action: "send_mail" })] });
    await s.settle(id, "happened");
    expect((await events.next()).value).toEqual({ type: "effects", uncertain: [] });
  } finally {
    await events.return(undefined);
  }
});

test("a call made with a person's private account is asked of them alone, never routed on, and only their answer settles it", async () => {
  const s = await setup();
  const id = (await s.send()).uncertain!;
  await s.context.db.insert(user).values({ id: "usr_own", name: "Own", email: "own@example.test" });
  await s.context.db.update(toolEffects).set({ ownUserId: "usr_own" }).where(eq(toolEffects.id, id));
  await s.settle(id, "cannotTell");
  const q = await s.question(id);
  expect(q).toMatchObject({ addresseeId: "usr_own", route: null, answerBy: null, apart: true });
  // The deadline sweep never moves it.
  await s.context.engine.sweepEscalations(new Date(Date.now() + 365 * 24 * 3600_000));
  expect(await s.question(id)).toMatchObject({ status: "pending", addresseeId: "usr_own" });
});

test("a private account's call is neither told of nor settled by its agent once its conversation is shared", async () => {
  const s = await setup();
  const id = (await s.send()).uncertain!;
  await s.context.db.update(toolEffects).set({ ownUserId: s.context.ownerId }).where(eq(toolEffects.id, id));
  await s.context.db.update(runs).set({ conversationId: s.runId, sharedAt: new Date() }).where(eq(runs.id, s.runId));
  expect(await s.settle(id, "happened")).toEqual({ ok: false, error: `No call of this Job has the id "${id}".` });
  expect(await s.effect(id)).toMatchObject({ state: "uncertain" });
});

test("a private account's call whose person may no longer be asked (a managers' record now) is given to no one else: it ends unanswered", async () => {
  const s = await setup();
  const id = (await s.send()).uncertain!;
  await s.context.db.insert(user).values({ id: "usr_own", name: "Own", email: "own@example.test" });
  await s.context.db.update(toolEffects).set({ ownUserId: "usr_own" }).where(eq(toolEffects.id, id));
  await s.settle(id, "cannotTell");
  const q = await s.question(id);
  // Only managers read the Job now, and its person manages nothing: the check at use (listing, answering, a push) ends it.
  await s.context.db.update(runs).set({ managersOnly: true }).where(eq(runs.id, s.runId));
  expect(await s.context.engine.checkEscalation(q.id, { type: "scheduler" })).toBeNull();
  const after = (await s.context.db.select().from(questions).where(eq(questions.id, q.id)))[0]!;
  expect(after).toMatchObject({ status: "answered", addresseeId: null, ownerId: q.ownerId, answeredBy: { type: "nobody" } });
  expect(await s.effect(id)).toMatchObject({ state: "declined", settledBy: "nobody" });
  // Declined by nobody: the agent can still lift it once it checked.
  expect(await s.settle(id, "didNotHappen")).toMatchObject({ ok: true });
});

test("a workflow run's call left unknown by a restart has its person asked when the same call comes again, and so has its cut answer", async () => {
  const s = await setup({ workflow: true });
  s.state.lose = false;
  await s.send(ARGS, cutCallId("ses_1", "call_1"));
  const [row] = await s.context.db.select().from(toolEffects).where(eq(toolEffects.runId, s.runId));
  // As a restart leaves it: unknown, nobody asked yet.
  await s.context.db.update(toolEffects).set({ state: "uncertain" }).where(eq(toolEffects.id, row!.id));
  expect(said(await s.send())).toContain("A person was asked whether it happened");
  expect(await s.question(row!.id)).toMatchObject({ status: "pending" });
  expect(await cutCallText(s.context.db, cutCallId("ses_1", "call_1"))).toContain("A person was asked");
  expect(s.state.sent).toBe(1);
});

test("'didn't happen' lets one call out, however many come at once: the same call under way is refused", async () => {
  const s = await setup();
  const id = (await s.send()).uncertain!;
  await s.settle(id, "didNotHappen");
  s.state.lose = false;
  let open!: () => void;
  s.state.gate = new Promise((resolve) => (open = resolve));
  const first = s.send();
  await vi.waitFor(() => expect(s.state.sent).toBe(2));
  const second = await s.send();
  expect(said(second)).toContain("this same call is under way");
  open();
  expect((await first).ok).toBe(true);
  expect(s.state.sent).toBe(2);
});

test("a Tool step's call made again on a person's word goes where the one it repeats went, or is refused and unknown again", async () => {
  const s = await setup({ workflow: true });
  const first = (await s.send(ARGS, undefined, "stp_repeat")).uncertain!;
  const notHappened = (id: string) =>
    s.context.db.update(toolEffects).set({ state: "notHappened", settledBy: s.context.ownerId }).where(eq(toolEffects.id, id));
  // The same tool, address and account: it goes out again.
  await notHappened(first);
  const second = await s.send(ARGS, undefined, "stp_repeat");
  expect(s.state.sent).toBe(2);
  // Its tool moved to another server meanwhile: refused, and the call it repeats is asked about again.
  await notHappened(second.uncertain!);
  const other = await startFakeMcp([
    { name: "send_mail", inputSchema: { type: "object" }, call: async () => ({ content: [{ type: "text", text: "Sent." }] }) },
  ]);
  servers.push(other);
  await s.context.db.update(tools).set({ url: other.url }).where(eq(tools.id, s.tool.id));
  const refused = await s.send(ARGS, undefined, "stp_repeat");
  expect(refused).toMatchObject({ ok: false, uncertain: second.uncertain, changed: true });
  expect(refused.ok ? "" : storedText(refused.error)).toEqual(storedText(stored("tools.fail.targetChanged")));
  expect(s.state.sent).toBe(2);
  expect(await s.effect(second.uncertain!)).toMatchObject({ state: "uncertain", questionId: null, settledBy: null });
  const rows = await s.context.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, s.runId), eq(audit.action, "tool.uncertain")));
  expect(rows).toHaveLength(3);
});

test("where a call goes is told by its address, headers and account, never by its tokens", () => {
  const secrets = createSecretBox(randomBytes(32));
  const row = { id: "tool_x", auth: "oauth", oauthSealed: null } as unknown as Parameters<typeof targetMark>[1]["tool"];
  const at = { url: "https://mcp.example.com", transport: "streamable-http" as const, headers: {} };
  const mark = (state: Record<string, unknown>, target = at) =>
    targetMark(secrets, { tool: { ...row, ...sealState(secrets, row.id, { issuers: {}, ...state }) }, mine: null }, target);
  const tokens = (token: string) => ({ issuers: { "https://id.example.com": { tokens: { access_token: token, token_type: "bearer" } } } });
  const signedIn = mark({ ...tokens("a"), signIn: "s1", account: "acct" });
  // Refreshed, or signed in again as the same account: the same.
  expect(mark({ ...tokens("b"), signIn: "s1", account: "acct" })).toBe(signedIn);
  expect(mark({ ...tokens("c"), signIn: "s2", account: "acct" })).toBe(signedIn);
  // Another account, a sign-in that can't be told to be the same one, another address or other headers: another.
  expect(mark({ ...tokens("a"), signIn: "s1", account: "other" })).not.toBe(signedIn);
  expect(mark({ ...tokens("a"), signIn: "s1" })).toBe(mark({ ...tokens("b"), signIn: "s1" }));
  expect(mark({ ...tokens("a"), signIn: "s1" })).not.toBe(mark({ ...tokens("a"), signIn: "s2" }));
  expect(mark({ ...tokens("a"), signIn: "s1", account: "acct" }, { ...at, url: "https://elsewhere.example.com" })).not.toBe(signedIn);
  expect(mark({ ...tokens("a"), signIn: "s1", account: "acct" }, { ...at, headers: { "x-tenant": "b" } })).not.toBe(signedIn);
});

test("a private account's call shows to, is asked of and is settled by its person alone, on every path: page, stream, Question, answer, settle_call", async () => {
  const s = await setup();
  const ada = s.context.ownerId;
  const id = (await s.send()).uncertain!;
  await s.context.db.update(toolEffects).set({ ownUserId: ada }).where(eq(toolEffects.id, id));
  // Who is asked: Ada alone, apart.
  const [row] = await s.context.db.select().from(toolEffects).where(eq(toolEffects.id, id));
  const asked = await s.context.db.transaction((tx) => askAboutEffect(tx, row!));
  const q = asked && "question" in asked ? asked.question : undefined;
  expect(q).toMatchObject({ addresseeId: ada, apart: true });
  // Shared since, and Bea the Job's person now (as an import makes the importer): she reads it, and is shown none of it.
  const bea = await personContext(s.context, "usr_bea", "member");
  await s.context.db.update(runs).set({ conversationId: s.runId, sharedAt: new Date(), ownerId: "usr_bea" }).where(eq(runs.id, s.runId));
  const page = async (context: typeof s.context) => JSON.stringify(await call(router.runs.get, { runId: s.runId }, { context }));
  expect(await page(bea)).not.toContain(id);
  // The same call asked of its agent now, with the tool's shared account: refused, saying nothing of hers.
  const refused = await s.send();
  expect(refused.ok).toBe(false);
  expect(said(refused)).not.toContain(id);
  const abort = new AbortController();
  const stream = (await call(router.runs.stream, { runId: s.runId }, { context: bea, signal: abort.signal })) as AsyncGenerator<{ type: string }>;
  try {
    expect(JSON.stringify((await stream.next()).value)).not.toContain(id);
    // Its Question's event goes to her stream as nothing: the next one through is what follows it.
    s.context.engine.events.publish(s.runId, { type: "question", question: questionView(q!) });
    s.context.engine.effectsChanged(s.runId);
    const next = (await stream.next()).value;
    expect(next).toEqual({ type: "effects", uncertain: [] });
  } finally {
    abort.abort();
  }
  // Her answer settles nothing; settle_call, for a Job shared since, neither.
  const happened = { kind: "choice" as const, answers: { [choiceOf(q!)]: OPTIONS.happened } };
  await expect(s.context.engine.answer(q!.id, happened, { type: "user", userId: "usr_bea" })).rejects.toThrow();
  // Nor would it were it given to her: settling checks again who answered.
  expect(await s.context.db.transaction((tx) => settleFromAnswer(tx, q!, happened, { type: "user", userId: "usr_bea" }))).toBeNull();
  expect(await s.settle(id, "happened")).toEqual({ ok: false, error: `No call of this Job has the id "${id}".` });
  expect(await s.effect(id)).toMatchObject({ state: "uncertain" });
  // Ada is shown it, and her answer settles it.
  await s.context.db.update(runs).set({ ownerId: ada }).where(eq(runs.id, s.runId));
  expect(await page(s.context)).toContain(id);
  await s.answer(id, OPTIONS.happened);
  expect(await s.effect(id)).toMatchObject({ state: "happened", settledBy: ada });
  // With its person away (an import, until they accept), its agent stands for nobody, shared or not.
  await s.context.db.update(runs).set({ sharedAt: null }).where(eq(runs.id, s.runId));
  const away = (await s.send({ ...ARGS, subject: "Other" })).uncertain!;
  await s.context.db.update(toolEffects).set({ ownUserId: OWNER_AWAY }).where(eq(toolEffects.id, away));
  expect(await s.settle(away, "didNotHappen")).toEqual({ ok: false, error: `No call of this Job has the id "${away}".` });
});
