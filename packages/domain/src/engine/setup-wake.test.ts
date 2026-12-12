import type { HarnessEvent } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { audit, messages, roots, runs, stepRuns } from "../db/schema.ts";
import type { SetupEvent } from "../messages/record-result.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { resumePrompt } from "./answers.ts";
import { WAKE_TEXT } from "./chats.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";
import type { MessageRow } from "./views.ts";

const SIGNED_IN: SetupEvent = { kind: "event", event: "signed-in", toolId: "tool_github", name: "GitHub" };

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
    return { runId, stepId, sessionId: sessionId!, emit, answer, events, sent, step };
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

test("a step done while the wake is unanswered or a turn runs doesn't wake again; once the agent answered, the next one does", async () => {
  const w = await world();
  const c = await w.conversation();
  expect(await w.engine.wakeChat(c.runId, SIGNED_IN, w.ownerId)).toBe(true);
  // Not answered yet.
  expect(await w.engine.wakeChat(c.runId, { ...SIGNED_IN, event: "settings-saved" }, w.ownerId)).toBe(false);
  // Its turn under way.
  await c.emit({ type: "turn-start", turnId: "woken", interruptible: true });
  expect(await w.engine.wakeChat(c.runId, { ...SIGNED_IN, event: "settings-saved" }, w.ownerId)).toBe(false);
  await c.emit({ type: "text", delta: "Signed in; one key left." });
  await c.emit({ type: "turn-end", turnId: "woken" });
  expect(await c.events()).toHaveLength(1);

  expect(await w.engine.wakeChat(c.runId, { ...SIGNED_IN, event: "settings-saved" }, w.ownerId)).toBe(true);
  await vi.waitFor(() =>
    expect(c.sent()).toEqual([
      [c.sessionId, WAKE_TEXT],
      [c.sessionId, WAKE_TEXT],
    ]),
  );
  expect((await c.events()).map((e) => e.result)).toEqual([SIGNED_IN, { ...SIGNED_IN, event: "settings-saved" }]);
});

test("a paused Job, a chat waiting on a Question, or a conversation with no setup card, isn't woken: nothing is written, not even a hold", async () => {
  const w = await world();
  const c = await w.conversation();
  const [run] = await w.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, c.runId));
  await w.db.update(roots).set({ state: "paused" }).where(eq(roots.id, run!.rootId!));
  expect(await w.engine.wakeChat(c.runId, SIGNED_IN, w.ownerId)).toBe(false);
  expect(await c.events()).toEqual([]);
  expect((await c.step()).pendingAction).toBeNull();
  // Going again: the next step done wakes it.
  await w.db.update(roots).set({ state: "going" }).where(eq(roots.id, run!.rootId!));
  expect(await w.engine.wakeChat(c.runId, SIGNED_IN, w.ownerId)).toBe(true);

  // Waiting on a Question or an Approval: the person answers it first.
  const asked = await w.conversation();
  await w.db.update(stepRuns).set({ status: "waiting" }).where(eq(stepRuns.id, asked.stepId));
  expect(await w.engine.wakeChat(asked.runId, SIGNED_IN, w.ownerId)).toBe(false);
  expect(await asked.events()).toEqual([]);

  const bare = await w.conversation(false);
  expect(await w.engine.wakeChat(bare.runId, SIGNED_IN, w.ownerId)).toBe(false);
  expect(await bare.events()).toEqual([]);
  expect(bare.sent()).toEqual([]);
});

test("a wake carried into a resumed session keeps its own words, never as the owner's", () => {
  const row = (id: string, text: string, result: MessageRow["result"]) => ({ id, text, result, role: "user", files: null }) as MessageRow;
  const { prompt } = resumePrompt(null, [], [row("m1", WAKE_TEXT, SIGNED_IN), row("m2", "Thanks", null)], []);
  expect(prompt).toContain(`\n\n${WAKE_TEXT}`);
  expect(prompt).not.toContain(`The owner wrote: ${WAKE_TEXT}`);
  expect(prompt).toContain("The owner wrote: Thanks");
});
