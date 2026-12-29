import type { HarnessEvent } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import type { AuditAction } from "../audit/model.ts";
import { audit, messages, proposals, questions, runs, setupSteps, stepRuns } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { callPlatformTool, type JobIdentity } from "./call.ts";
import type { Readiness } from "./readiness.ts";
import { inInbox } from "./setup-test-support.ts";

/** The owner's conversation with an agent that configures, its first turn over. `placement: "button"` makes it a Job with no chat. */
async function world(placement: "chat" | "button" = "chat") {
  const base = await ownerContext();
  const { db, ownerId, workspaceId } = base;
  const { runnerId } = await runnerWithClis(base, "Runner");
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: base });
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context: base });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Help.", config: { kind: "manual", placement } },
    { context: base },
  );
  const engine = new Engine(db, new FakeAdapter(), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const context = { ...base, engine };
  const runId = await engine.startJob(trigger.id, ownerId);
  const step = async () =>
    (
      await db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))
    )[0]!;
  await vi.waitFor(async () => expect((await step()).startDeliveredAt).toBeTruthy());
  const { sessionId } = await step();
  let seq = 0;
  const emit = (event: HarnessEvent) => engine.onHarnessEvent(sessionId!, event, { runnerId, seq: ++seq });
  const starts = (turnId: string) => emit({ type: "turn-start", turnId, interruptible: true });
  const ends = async (turnId: string) => {
    await emit({ type: "text", delta: "Done." });
    await emit({ type: "turn-end", turnId });
  };
  await emit({ type: "cli-session", cliSessionId: "history" });
  await starts("first");
  await ends("first");
  const job: JobIdentity = { runId, ownerId, workspaceId, agentId: agent.id };
  const tool = (name: string, input: unknown) => callPlatformTool(context, job, name, input);
  const ask = async (add: object[], remove: string[] = []) => {
    const made = await tool("setup_steps", { add, remove });
    if (!made.ok) throw new Error(made.error);
    return (made.output as Readiness).asked;
  };
  const tick = (stepId: string, state: "open" | "done" | "cant" = "done", as: typeof context = context) =>
    call(router.tools.tickSetupStep, { runId, stepId, state }, { context: as });
  const read = (as: typeof context = context) => call(router.tools.setupReadiness, { runId }, { context: as });
  const wakes = async () =>
    (
      await db
        .select({ result: messages.result })
        .from(messages)
        .where(and(eq(messages.runId, runId), sql`${messages.result}->>'kind' = 'event'`))
    ).length;
  const rows = (action: AuditAction) => db.select().from(audit).where(eq(audit.action, action));
  return { context, db, engine, job, runId, tool, ask, tick, read, wakes, rows, starts, ends };
}

const SENDER = { title: "Add a sender", note: "So replies come from it", instructions: ["Open the settings.", "Add the address."] };
const RESPONDER = { title: "Turn off the responder", required: false };

test("an agent lists steps with no proposal: the conversation gets one card, and a required open one holds ready back", async () => {
  const w = await world();
  const [sender, responder] = await w.ask([SENDER, RESPONDER]);
  expect([sender, responder]).toEqual([
    { id: expect.any(String), ...SENDER, otherwise: null, required: true, state: "open", changedAt: null, manager: null },
    {
      id: expect.any(String),
      title: RESPONDER.title,
      note: null,
      instructions: [],
      otherwise: null,
      required: false,
      state: "open",
      changedAt: null,
      manager: null,
    },
  ]);
  const [vat] = (await w.ask([{ title: "Find your VAT number" }])).slice(2);
  expect(await w.read()).toMatchObject({ made: false, asked: [sender, responder, vat], ready: false });
  const cards = await w.db
    .select()
    .from(messages)
    .where(and(eq(messages.runId, w.runId), sql`${messages.result}->>'kind' = 'setup'`));
  expect(cards).toHaveLength(1);

  // An open step is taken back; a done one, or another conversation's, isn't, and then nothing is.
  await w.tick(sender!.id);
  expect(await w.tool("setup_steps", { remove: [vat!.id, sender!.id] })).toMatchObject({ ok: false, error: expect.stringContaining("Nothing was changed") });
  const [mine] = await w.db.select().from(runs).where(eq(runs.id, w.runId));
  await w.db.insert(runs).values({ ...mine!, id: "run_other", tokenHash: null });
  await w.db.insert(setupSteps).values({ id: "sts_other", runId: "run_other", title: "Theirs", instructions: [], required: true });
  expect(await w.tool("setup_steps", { remove: [vat!.id, "sts_other"] })).toMatchObject({ ok: false, error: expect.stringContaining("Nothing was changed") });
  expect((await w.ask([], [vat!.id])).map((s) => s.state)).toEqual(["done", "open"]);
  // The optional one holds nothing back.
  expect(await w.read()).toMatchObject({ ready: true });
  expect(await w.tool("setup_steps", {})).toMatchObject({ ok: false });
  expect(await w.tool("setup_steps", { add: Array.from({ length: 19 }, () => RESPONDER) })).toMatchObject({ ok: false });

  // Counts and ids only.
  const recorded = [...(await w.rows("platform.call")), ...(await w.rows("conversation.stepTicked"))];
  expect(recorded.map((r) => r.details)).toContainEqual({ tool: "setup_steps", items: 2 });
  expect(recorded.at(-1)).toMatchObject({ jobId: w.runId, resourceType: "job", details: { setupStepId: sender!.id, elementKind: "required" } });
  expect(JSON.stringify(recorded)).not.toContain("sender");
});

test("steps are refused while a proposal of the conversation waits for approval, and listed once it is approved", async () => {
  const w = await world();
  await w.db.insert(proposals).values({ id: "prop_waiting", runId: w.runId, agentId: w.job.agentId, items: [], status: "asked" });
  expect(await w.tool("setup_steps", { add: [SENDER] })).toMatchObject({ ok: false, error: expect.stringContaining("waits for approval") });
  expect(await w.db.select().from(setupSteps).where(eq(setupSteps.runId, w.runId))).toHaveLength(0);
  expect(await w.read()).toMatchObject({ asked: [] });
  await w.db.update(proposals).set({ status: "approved" }).where(eq(proposals.id, "prop_waiting"));
  expect(await w.ask([SENDER])).toHaveLength(1);
});

test("only the last required step wakes the agent, whatever is ticked twice or optional", async () => {
  const w = await world();
  const [first, second, optional] = await w.ask([SENDER, { title: "Find your VAT number" }, RESPONDER]);
  await w.tick(first!.id);
  expect(await w.wakes()).toBe(0);
  await w.tick(second!.id);
  expect(await w.wakes()).toBe(1);
  await w.tick(second!.id);
  await w.starts("woken");
  await w.ends("woken");
  await w.tick(optional!.id);
  expect(await w.wakes()).toBe(1);
  expect(await w.rows("conversation.stepTicked")).toHaveLength(3);
});

test("a last step ticked while a turn runs wakes the agent at that turn's end; unticked before it, or read by the agent, it doesn't", async () => {
  const w = await world();
  const [step] = await w.ask([SENDER]);
  await w.starts("busy");
  await w.tick(step!.id);
  expect(await w.wakes()).toBe(0);
  await w.ends("busy");
  expect(await w.wakes()).toBe(1);

  await w.starts("woken");
  await w.tick(step!.id, "open");
  await w.tick(step!.id);
  await w.tick(step!.id, "open");
  await w.ends("woken");
  expect(await w.wakes()).toBe(1);
  expect(await w.rows("conversation.stepUnticked")).toHaveLength(2);

  await w.starts("reads");
  await w.tick(step!.id);
  expect(await w.tool("setup_readiness", {})).toMatchObject({ ok: true, output: { ready: true, asked: [{ state: "done" }] } });
  await w.ends("reads");
  expect(await w.wakes()).toBe(1);
});

test("a step its person can't do: with another way, it counts as settled; without one, the agent is woken to find it, and the setup waits", async () => {
  const w = await world();
  const OTHERWISE = "I'll reply from your own address instead.";
  const [sender, vat] = await w.ask([{ ...SENDER, otherwise: OTHERWISE }, { title: "Find your VAT number" }, RESPONDER]);
  // Another required step is left.
  await w.tick(sender!.id, "cant");
  expect(await w.wakes()).toBe(0);
  expect(await w.read()).toMatchObject({ ready: false, asked: [{ state: "cant", otherwise: OTHERWISE }, { state: "open" }, { state: "open" }] });

  await w.tick(vat!.id, "cant");
  expect(await w.wakes()).toBe(1);
  expect(await w.read()).toMatchObject({ ready: false });
  // The agent does without it: what is left is settled.
  await w.starts("woken");
  expect((await w.ask([], [vat!.id])).map((s) => s.state)).toEqual(["cant", "open"]);
  await w.ends("woken");
  expect(await w.read()).toMatchObject({ ready: true });

  // They can after all: to do again, then done, which lets the agent go on.
  await w.tick(sender!.id, "open");
  expect(await w.read()).toMatchObject({ ready: false });
  await w.tick(sender!.id);
  expect(await w.wakes()).toBe(2);
  const declined = await w.rows("conversation.stepDeclined");
  expect(declined.map((r) => r.details)).toEqual([
    { setupStepId: sender!.id, elementKind: "required" },
    { setupStepId: vat!.id, elementKind: "required" },
  ]);
});

test("a step with no other way, said during a turn, still reaches the agent when another step is to do again", async () => {
  const w = await world();
  const [sender, vat] = await w.ask([SENDER, { title: "Find your VAT number" }]);
  await w.tick(sender!.id);
  await w.starts("busy");
  await w.tick(vat!.id, "cant");
  await w.tick(sender!.id, "open");
  await w.ends("busy");
  expect(await w.wakes()).toBe(1);
});

test("a tick whose wake never ran (the process stopped) is told at the scheduler's next pass", async () => {
  const w = await world();
  const [step] = await w.ask([SENDER]);
  const wake = vi.spyOn(w.engine, "wakeChat").mockRejectedValueOnce(new Error("stopped"));
  await w.tick(step!.id);
  wake.mockRestore();
  expect(await w.wakes()).toBe(0);
  await w.engine.wakeAllOwed();
  expect(await w.wakes()).toBe(1);
});

test("only the conversation's person ticks: who reads a shared one sees the steps, and anyone else neither", async () => {
  const w = await world();
  const [step] = await w.ask([SENDER]);
  const bo = { ...(await personContext(w.context, "bo", "manager")), engine: w.engine };
  await expect(w.read(bo)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(w.tick(step!.id, "done", bo)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await w.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, w.runId));
  expect(await w.read(bo)).toMatchObject({ asked: [step] });
  await expect(w.tick(step!.id, "done", bo)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(w.tick("sts_none")).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Nor does its agent tick for them.
  expect(await w.tool("tools_tickSetupStep", { runId: w.runId, stepId: step!.id, state: "done" })).toEqual({ ok: false, error: "Unknown tool" });
  expect(await w.read()).toMatchObject({ asked: [step] });
});

test("a Job with no chat lists no steps: no one would see them", async () => {
  const w = await world("button");
  expect(await w.tool("setup_steps", { add: [SENDER] })).toMatchObject({ ok: false });
  expect((await w.read()).asked).toEqual([]);
});

test("a setup is in its person's Inbox, and on the bell, exactly while its card has a step for them", async () => {
  const w = await world();
  expect(await inInbox(w.context, w.runId)).toBe(false);
  const [sender, vat, responder] = await w.ask([{ ...SENDER, otherwise: "I'll reply from your own address." }, { title: "Find your VAT number" }, RESPONDER]);
  const says = async (id: string, state: "open" | "done" | "cant") => {
    await w.tick(id, state);
    return inInbox(w.context, w.runId);
  };
  expect(await inInbox(w.context, w.runId)).toBe(true);
  // Settled by another way, then the last one done; the optional one never counts.
  expect(await says(sender!.id, "cant")).toBe(true);
  expect(await says(vat!.id, "done")).toBe(false);
  expect(await says(responder!.id, "done")).toBe(false);
  expect(await says(vat!.id, "open")).toBe(true);
  // With no other way, it is the agent's to find one: the setup isn't ready, and nothing in it is for them.
  expect(await says(vat!.id, "cant")).toBe(false);
  expect(await w.read()).toMatchObject({ ready: false });
  expect(await says(vat!.id, "open")).toBe(true);
  // Taken back by the agent.
  await w.ask([], [vat!.id]);
  expect(await inInbox(w.context, w.runId)).toBe(false);

  // A Question waiting in the conversation is an item of its own, beside the setup.
  await w.ask([{ title: "Choose a plan" }]);
  const stepRunId = (await w.db.select({ id: stepRuns.id }).from(stepRuns).where(eq(stepRuns.runId, w.runId)))[0]!.id;
  await w.db.insert(questions).values({
    id: "q_1",
    runId: w.runId,
    stepRunId,
    addresseeId: w.job.ownerId,
    kind: "question",
    placement: "notifications",
    status: "pending",
    payload: { kind: "free", question: "Which?" },
  } as never);
  expect(await inInbox(w.context, w.runId)).toBe(true);

  // Shared, its readers have nothing to do there.
  await w.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, w.runId));
  const bo = { ...(await personContext(w.context, "bo", "manager")), engine: w.engine };
  expect(await call(router.questions.setups, undefined, { context: bo })).toEqual([]);
  expect(await call(router.questions.count, undefined, { context: bo })).toEqual({ count: 0 });
  // Emptied by retention, nobody can go on with it.
  await w.db.update(questions).set({ status: "expired" }).where(eq(questions.id, "q_1"));
  await w.db.update(runs).set({ contentRemovedAt: new Date() }).where(eq(runs.id, w.runId));
  expect(await call(router.questions.setups, undefined, { context: w.context })).toEqual([]);
  expect(await call(router.questions.count, undefined, { context: w.context })).toEqual({ count: 0 });
});

test("Not now takes a setup out of the Inbox until its agent asks for something new, not when a step is unticked or reworded", async () => {
  const w = await world();
  const [sender, vat] = await w.ask([SENDER, { title: "Find your VAT number" }]);
  const notNow = (as: typeof w.context = w.context) => call(router.tools.postponeSetup, { runId: w.runId }, { context: as });
  const stays = async () => expect(await inInbox(w.context, w.runId, { postponed: true })).toBe(false);
  await w.tick(vat!.id);
  await notNow();
  await notNow();
  await stays();
  // The conversation keeps its list, and the agent isn't told.
  expect(await w.read()).toMatchObject({ ready: false, asked: [{ state: "open" }, { state: "done" }] });
  expect(await w.wakes()).toBe(0);
  const recorded = await w.rows("conversation.setupPostponed");
  expect(recorded).toEqual([expect.objectContaining({ jobId: w.runId, actor: { type: "user", userId: w.job.ownerId }, details: {} })]);

  await w.tick(vat!.id, "open");
  await stays();
  // Reworded: taken back and added again in one call. An optional step asks nothing of them either.
  const reworded = await w.ask([{ ...SENDER, title: "Add the address as a sender" }, RESPONDER], [sender!.id]);
  expect(reworded).toHaveLength(3);
  await stays();

  await w.ask([{ title: "Verify the domain" }]);
  expect(await inInbox(w.context, w.runId)).toBe(true);
  // So is another way around a step they can't do.
  await notNow();
  await w.tick(vat!.id, "cant");
  await w.ask([{ title: "Ask your accountant for it" }], [vat!.id]);
  expect(await inInbox(w.context, w.runId)).toBe(true);

  // Theirs alone to say.
  await w.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, w.runId));
  const bo = { ...(await personContext(w.context, "bo", "manager")), engine: w.engine };
  await expect(notNow(bo)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await w.tool("tools_postponeSetup", { runId: w.runId })).toEqual({ ok: false, error: "Unknown tool" });
  expect(await inInbox(w.context, w.runId)).toBe(true);
});

test("the bell counts again by itself as a setup changes, for its person alone", async () => {
  const w = await world();
  const changed = vi.spyOn(w.engine, "questionChanged");
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const counts = await call(router.questions.stream, undefined, { context: w.context, signal: stop.signal });
  const next = async () => (await counts.next()).value;
  expect(await next()).toEqual({ count: 0, permissions: expect.any(Array) });
  const [step] = await w.ask([SENDER]);
  expect(await next()).toEqual({ count: 1, permissions: expect.any(Array) });
  await call(router.tools.postponeSetup, { runId: w.runId }, { context: w.context });
  expect(await next()).toEqual({ count: 0, permissions: expect.any(Array) });
  await w.ask([{ title: "Verify the domain" }]);
  expect(await next()).toEqual({ count: 1, permissions: expect.any(Array) });
  await w.tick(step!.id);
  expect(await next()).toEqual({ count: 1, permissions: expect.any(Array) });
  // No push is sent for it, nor any other member's bell read again.
  expect(changed).not.toHaveBeenCalled();
});
