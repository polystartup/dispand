import type { HarnessEvent } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, messages, roots, runs, stepRuns, workspaceMembers } from "../db/schema.ts";
import type { SetupEvent } from "../messages/record-result.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { resumePrompt } from "./answers.ts";
import { WAKE_TEXT } from "./chats.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";
import type { MessageRow } from "./views.ts";

const SIGNED_IN: SetupEvent = { kind: "event", event: "signed-in", toolId: "tool_github", name: "GitHub" };
const DONE: SetupEvent = { kind: "event", event: "steps-changed" };

/** The owner's chat Jobs on one engine, each started, its first turn over and, with `card`, its setup card added. */
async function world() {
  const context = await ownerContext();
  const { db, ownerId } = context;
  const { runnerId } = await runnerWithClis(context, "Runner");
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "Help.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const fake = new FakeAdapter();
  const engine = new Engine(db, fake, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());

  async function conversation(card = true) {
    const runId = await engine.startJob(trigger.id, ownerId);
    const step = async () =>
      (
        await db
          .select()
          .from(stepRuns)
          .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
      )[0]!;
    await vi.waitFor(async () => expect((await step()).startDeliveredAt).toBeTruthy());
    const { id: stepId, sessionId } = await step();
    let seq = 0;
    const emit = (event: HarnessEvent) => engine.onHarnessEvent(sessionId!, event, { runnerId, seq: ++seq });
    /** One turn of the agent's, answering what it was sent. */
    const answer = async (turnId: string) => {
      await emit({ type: "turn-start", turnId, interruptible: true });
      await emit({ type: "text", delta: "Done." });
      await emit({ type: "turn-end", turnId });
    };
    await emit({ type: "cli-session", cliSessionId: `history_${runId}` });
    await answer("first");
    // As `addSetupCard` adds it once an item of an applied proposal is made.
    if (card)
      await db
        .insert(messages)
        .values({ id: `msg_card_${runId}`, ownerId, runId, stepRunId: stepId, role: "tool", text: "setup", result: { kind: "setup", runId } });
    const events = () =>
      db
        .select()
        .from(messages)
        .where(and(eq(messages.runId, runId), sql`${messages.result}->>'kind' = 'event'`));
    const sent = () => fake.sent.filter(([s]) => s === sessionId);
    /** Since when the conversation owes its agent a turn for a step done. */
    const owed = async () => (await db.select({ at: runs.setupWakeAt }).from(runs).where(eq(runs.id, runId)))[0]!.at;
    return { runId, stepId, sessionId: sessionId!, emit, answer, events, sent, step, owed };
  }
  return { context, db, ownerId, engine, fake, conversation };
}

test("a setup step done wakes its conversation once, with an input of Dispand's that names no person, audited by ids and kinds", async () => {
  const w = await world();
  const c = await w.conversation();
  const other = await w.conversation();

  // Two steps done at once: one turn.
  const woken = await Promise.all([w.engine.wakeChat(c.runId, SIGNED_IN, w.ownerId), w.engine.wakeChat(c.runId, SIGNED_IN, w.ownerId)]);
  expect(woken.toSorted()).toEqual([false, true]);
  await vi.waitFor(() => expect(c.sent()).toEqual([[c.sessionId, WAKE_TEXT]]));
  // Marked delivered once the send returns, just after it.
  await vi.waitFor(async () => expect((await c.events())[0]?.deliveredAt).toBeInstanceOf(Date));
  const [event, ...more] = await c.events();
  expect(more).toEqual([]);
  // Not the person's words: no sender, the event's kind and the tool on it; the session reads a fixed sentence.
  expect(event).toMatchObject({ role: "user", ownerId: null, text: WAKE_TEXT, result: SIGNED_IN, deliveredAt: expect.any(Date) });
  expect(WAKE_TEXT).not.toContain("GitHub");

  // Only the conversation it was done from.
  expect(await other.events()).toEqual([]);
  expect(other.sent()).toEqual([]);

  const rows = await w.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, c.runId), eq(audit.action, "job.woken")));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ resourceType: "job", details: { toolId: "tool_github", operation: "signed-in" } });
  expect(JSON.stringify(rows)).not.toContain("GitHub");

  // A drafted agent set up: audited by the agent's id and the event's kind, never its name.
  expect(await w.engine.wakeChat(other.runId, { kind: "event", event: "agent-set-up", agentId: "agent_dev", name: "Developer" }, w.ownerId)).toBe(true);
  const [setUp] = await w.db
    .select()
    .from(audit)
    .where(and(eq(audit.jobId, other.runId), eq(audit.action, "job.woken")));
  expect(setUp!.details).toEqual({ agentId: "agent_dev", operation: "agent-set-up" });
});

test("a step done while the wake is unanswered or a turn runs wakes once more at that turn's end; once the agent answered, the next one does", async () => {
  const w = await world();
  const c = await w.conversation();
  expect(await w.engine.wakeChat(c.runId, SIGNED_IN, w.ownerId)).toBe(true);
  // Not answered yet.
  expect(await w.engine.wakeChat(c.runId, { ...SIGNED_IN, event: "settings-saved" }, w.ownerId)).toBe(false);
  // Its turn under way: one more turn, at its end, whatever was done meanwhile.
  await c.emit({ type: "turn-start", turnId: "woken", interruptible: true });
  expect(await w.engine.wakeChat(c.runId, { ...SIGNED_IN, event: "settings-saved" }, w.ownerId)).toBe(false);
  await c.emit({ type: "text", delta: "Signed in; one key left." });
  expect(await c.events()).toHaveLength(1);
  await c.emit({ type: "turn-end", turnId: "woken" });
  expect((await c.events()).map((e) => e.result)).toEqual([SIGNED_IN, DONE]);
  expect(await c.owed()).toBeNull();
  await c.answer("told");
  expect(await c.events()).toHaveLength(2);

  expect(await w.engine.wakeChat(c.runId, { ...SIGNED_IN, event: "settings-saved" }, w.ownerId)).toBe(true);
  await vi.waitFor(() =>
    expect(c.sent()).toEqual([
      [c.sessionId, WAKE_TEXT],
      [c.sessionId, WAKE_TEXT],
      [c.sessionId, WAKE_TEXT],
    ]),
  );
  expect((await c.events()).map((e) => e.result)).toEqual([SIGNED_IN, DONE, { ...SIGNED_IN, event: "settings-saved" }]);
});

test("a paused Job, a chat waiting on a Question, or a conversation with no setup card, isn't woken: no message, not even a hold, and the first two once they can be", async () => {
  const w = await world();
  const c = await w.conversation();
  const [run] = await w.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, c.runId));
  await w.db.update(roots).set({ state: "paused" }).where(eq(roots.id, run!.rootId!));
  expect(await w.engine.wakeChat(c.runId, SIGNED_IN, w.ownerId)).toBe(false);
  expect(await c.events()).toEqual([]);
  expect((await c.step()).pendingAction).toBeNull();
  await w.engine.wakeAllOwed();
  expect(await c.events()).toEqual([]);
  // Going again: the scheduler's next tick wakes it, once.
  await w.db.update(roots).set({ state: "going" }).where(eq(roots.id, run!.rootId!));
  await w.engine.wakeAllOwed();
  await w.engine.wakeAllOwed();
  expect((await c.events()).map((e) => e.result)).toEqual([DONE]);

  // Waiting on a Question or an Approval: the person answers it first.
  const asked = await w.conversation();
  await w.db.update(stepRuns).set({ status: "waiting" }).where(eq(stepRuns.id, asked.stepId));
  expect(await w.engine.wakeChat(asked.runId, SIGNED_IN, w.ownerId)).toBe(false);
  expect(await asked.events()).toEqual([]);
  expect(await asked.owed()).not.toBeNull();
  await w.db.update(stepRuns).set({ status: "running" }).where(eq(stepRuns.id, asked.stepId));
  await w.engine.wakeAllOwed();
  expect((await asked.events()).map((e) => e.result)).toEqual([DONE]);

  const bare = await w.conversation(false);
  expect(await w.engine.wakeChat(bare.runId, SIGNED_IN, w.ownerId)).toBe(false);
  expect(await bare.events()).toEqual([]);
  expect(bare.sent()).toEqual([]);
  expect(await bare.owed()).toBeNull();
});

test("a turn owed to someone who left the workspace since is never given", async () => {
  const w = await world();
  const c = await w.conversation();
  await personContext(w.context, "bo", "member");
  await w.db.update(runs).set({ ownerId: "bo", setupWakeAt: new Date() }).where(eq(runs.id, c.runId));
  await w.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "bo"));
  await w.engine.wakeAllOwed();
  expect(await c.events()).toEqual([]);
  expect(await c.owed()).toBeNull();
  expect(await w.engine.wakeChat(c.runId, SIGNED_IN, "bo")).toBe(false);
  expect(await c.events()).toEqual([]);
});

test("a model its person chose waits for their message: a setup step never applies it, and its turn stays owed", async () => {
  const w = await world();
  const c = await w.conversation();
  const { harnessId } = await c.step();
  const choose = (pending: boolean) =>
    w.db
      .update(stepRuns)
      .set({ chatSelection: { harnessId: harnessId!, model: "opus", effort: null, ...(pending ? { pending } : {}) } })
      .where(eq(stepRuns.id, c.stepId));
  await choose(true);
  // A runner connecting isn't their doing: nothing is owed for it.
  expect(await w.engine.wakeChat(c.runId, { kind: "event", event: "runner-connected", harnessId: harnessId!, name: "Claude" }, w.ownerId)).toBe(false);
  expect(await c.owed()).toBeNull();
  expect(await w.engine.wakeChat(c.runId, SIGNED_IN, w.ownerId)).toBe(false);
  await w.engine.wakeAllOwed();
  expect(await c.events()).toEqual([]);
  await choose(false);
  await w.engine.wakeAllOwed();
  expect((await c.events()).map((e) => e.result)).toEqual([DONE]);
});

test("a turn owed before its person moves the chat to another harness isn't given there: it may be their own subscription", async () => {
  const w = await world();
  const c = await w.conversation();
  const [run] = await w.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, c.runId));
  const { harnessId } = await c.step();
  // Paused, it can't take the turn its runner connecting gives it: the turn is owed.
  await w.db.update(roots).set({ state: "paused" }).where(eq(roots.id, run!.rootId!));
  const connected: SetupEvent = { kind: "event", event: "runner-connected", harnessId: harnessId!, name: "Claude" };
  expect(await w.engine.wakeChat(c.runId, connected, w.ownerId)).toBe(false);
  expect(await c.owed()).not.toBeNull();
  // Another model on the same harness keeps where it runs, and the turn.
  await w.engine.setChatSelection(c.runId, { harnessId: harnessId!, model: "opus", effort: null }, w.ownerId);
  expect(await c.owed()).not.toBeNull();
  const { runnerId } = (await w.db.select({ runnerId: stepRuns.runnerId }).from(stepRuns).where(eq(stepRuns.id, c.stepId)))[0]!;
  const other = await call(
    router.harnesses.create,
    { name: "Mine", runnerId: runnerId!, kind: "claude-code", permissionMode: "default" },
    { context: w.context },
  );
  await w.engine.setChatSelection(c.runId, { harnessId: other.id, model: null, effort: null }, w.ownerId);
  expect(await c.owed()).toBeNull();
  // A step they do after it is theirs: another model on the harness chosen keeps that turn.
  expect(await w.engine.wakeChat(c.runId, SIGNED_IN, w.ownerId)).toBe(false);
  await w.engine.setChatSelection(c.runId, { harnessId: other.id, model: "opus", effort: null }, w.ownerId);
  expect(await c.owed()).not.toBeNull();
  await w.db.update(runs).set({ setupWakeAt: null }).where(eq(runs.id, c.runId));
  // Going again, the choice applied as their message applies it: no turn they didn't start.
  await w.db.update(roots).set({ state: "going" }).where(eq(roots.id, run!.rootId!));
  await w.db
    .update(stepRuns)
    .set({ chatSelection: { harnessId: other.id, model: null, effort: null } })
    .where(eq(stepRuns.id, c.stepId));
  await w.engine.wakeAllOwed();
  expect(await c.events()).toEqual([]);
});

test("a chat completed after a quiet while is taken up again by a setup step, as by its person's message", async () => {
  const w = await world();
  const c = await w.conversation();
  await w.db
    .update(stepRuns)
    .set({ idleSince: new Date(Date.now() - 31 * 60_000) })
    .where(eq(stepRuns.id, c.stepId));
  await w.engine.settleIdleChats();
  expect((await c.step()).status).toBe("succeeded");
  // Not while what it started waits for a person.
  const [run] = await w.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, c.runId));
  await w.db.update(roots).set({ state: "paused" }).where(eq(roots.id, run!.rootId!));
  expect(await w.engine.wakeChat(c.runId, SIGNED_IN, w.ownerId)).toBe(false);
  expect((await c.step()).status).toBe("succeeded");
  expect(await c.owed()).not.toBeNull();
  await w.db.update(roots).set({ state: "going" }).where(eq(roots.id, run!.rootId!));
  expect(await w.engine.wakeChat(c.runId, SIGNED_IN, w.ownerId)).toBe(true);
  expect((await c.step()).status).toBe("running");
  expect((await c.events()).map((e) => e.result)).toEqual([SIGNED_IN]);
});

test("a wake carried into a resumed session keeps its own words, never as the owner's", () => {
  const row = (id: string, text: string, result: MessageRow["result"]) => ({ id, text, result, role: "user", files: null }) as MessageRow;
  const { prompt } = resumePrompt(null, [], [row("m1", WAKE_TEXT, SIGNED_IN), row("m2", "Thanks", null)], []);
  expect(prompt).toContain(`\n\n${WAKE_TEXT}`);
  expect(prompt).not.toContain(`The owner wrote: ${WAKE_TEXT}`);
  expect(prompt).toContain("The owner wrote: Thanks");
});
