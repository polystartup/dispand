import type { HarnessEvent, ServerToRunner } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import * as schema from "../db/schema.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, recordingHub, runnerWithClis, setHeld } from "../runners/test-support.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "./authorize.ts";
import { OPEN_SESSION_MS } from "./open-sessions.ts";

// A runner's session is at work from its start until its runner says it ended, whatever became of its Job
// (`workspace/open-sessions.ts`): on the CLI adapter itself, over a hub that records what it writes.

type Owner = Awaited<ReturnType<typeof ownerContext>>;

async function setup() {
  const owner = await ownerContext();
  const { db } = owner;
  const sent: ServerToRunner[] = [];
  const runner = { online: true };
  const engine = new Engine(
    db,
    new CliHarnessAdapter(
      db,
      recordingHub(sent, () => runner.online),
      owner.secrets,
    ),
    undefined,
    undefined,
    undefined,
    owner.secrets,
  );
  onTestFinished(() => engine.stop());
  const headers = new Headers({ cookie: owner.headers.get("cookie")!, [ORGANIZATION_HEADER]: owner.organizationId, [WORKSPACE_HEADER]: owner.workspaceId });
  const context = { ...owner, engine, headers } as unknown as Owner;
  const { runnerId } = await runnerWithClis(context, "Laptop");
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "acceptEdits" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  let seq = 0;
  const says = async (sessionId: string, ...events: HarnessEvent[]) => {
    for (const event of events) await engine.onHarnessEvent(sessionId, event, { runnerId, seq: ++seq });
    await engine.idle();
  };
  /** The sessions started so far, each told as received. */
  const started = async (n: number) => {
    const starts = await vi.waitFor(() => {
      const found = sent.flatMap((m) => (m.type === "session.start" ? [m] : []));
      expect(found).toHaveLength(n);
      return found;
    });
    await says(starts.at(-1)!.start.sessionId, { type: "received", n: starts.at(-1)!.n });
    return starts.at(-1)!.start;
  };
  const make = async (placement: "button" | "chat") => {
    const input = { agentId: agent.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement } } as const;
    const trigger = await call(router.triggers.create, input, { context });
    return engine.startJob(trigger.id, context.ownerId);
  };
  const stops = () => sent.flatMap((m) => (m.type === "session.stop" ? [m.sessionId] : []));
  const step = async (runId: string) =>
    (
      await db
        .select()
        .from(schema.stepRuns)
        .where(and(eq(schema.stepRuns.runId, runId), isNotNull(schema.stepRuns.sessionId)))
    )[0]!;
  const at = { workspaceId: context.workspaceId };
  const procedures = {
    ready: () => call(router.organization.readyWorkspace, at, { context }),
    left: () => call(router.organization.workLeft, at, { context }),
    stopWork: () => call(router.organization.stopAtWork, at, { context }),
    cancel: () => call(router.organization.cancelReadying, at, { context }),
    hold: () => call(router.organization.holdWorkspace, at, { context }),
  };
  return { context, db, engine, runner, runnerId, agent, sent, says, started, make, stops, step, ...procedures };
}

/** A chat whose first turn is over: idle, its session alive on its runner. */
async function idleChat(s: Awaited<ReturnType<typeof setup>>, during: HarnessEvent[] = []) {
  const runId = await s.make("chat");
  const { sessionId } = await s.started(1);
  await s.says(
    sessionId,
    { type: "cli-session", cliSessionId: "history" },
    { type: "turn-start", turnId: "t1", interruptible: true },
    ...during,
    { type: "text", delta: "Started." },
    { type: "turn-end", turnId: "t1" },
  );
  expect(await s.step(runId)).toMatchObject({ status: "running", turnStatus: "idle", working: false });
  return { runId, sessionId };
}

const still = (runner = "Laptop") => ({ kind: "session", name: "Clerk", runner });
const refusedBy = (atWork: unknown[]) => ({ code: "CONFLICT", data: { key: "workspace.atWork", atWork } });

test("a step that handed back its outputs succeeds, and its session is at work until its turn is over", async () => {
  const s = await setup();
  const { context, agent } = s;
  const workflow = await call(router.workflows.create, { name: "Draft" }, { context });
  const def = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [
      { id: "n_a", key: "a", type: "agent", name: "A", agentId: agent.id, prompt: "Do A." },
      { id: "n_b", key: "b", type: "agent", name: "B", agentId: agent.id, prompt: "Use {{a.x}}." },
    ],
    edges: [
      { from: "n_go", to: "n_a" },
      { from: "n_a", to: "n_b" },
    ],
  };
  await call(router.workflows.update, { id: workflow.id, name: "Draft", def } as never, { context });
  const runId = await s.engine.startRun(workflow.id);
  const first = await s.started(1);
  await s.says(first.sessionId, { type: "outputs-accepted", values: { x: "1" } });
  const second = await s.started(2);
  await s.says(second.sessionId, { type: "result", text: "Done." });
  const [run] = await s.db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  expect(run!.status).toBe("succeeded");

  const listed = [{ kind: "session", runId, name: "Draft", runner: "Laptop" }];
  await expect(s.hold()).rejects.toMatchObject(refusedBy(listed));
  await s.says(first.sessionId, { type: "result", text: "And done." });
  expect(await s.hold()).toEqual({ held: true });
});

test("a Job stopped while its runner is away is at work until its runner, back, says its session ended", async () => {
  const s = await setup();
  const runId = await s.make("button");
  const { sessionId } = await s.started(1);
  s.runner.online = false;
  expect(await s.stopWork()).toEqual({ stopped: 1 });
  await s.engine.idle();
  await expect(s.hold()).rejects.toMatchObject(refusedBy([{ ...still(), runId }]));
  expect(s.stops()).toEqual([]);

  // Back, it is told to end, whether it still lists the session or not.
  s.runner.online = true;
  await s.engine.reconcile(s.runnerId, [], "conn_2");
  await s.engine.idle();
  expect(s.stops()).toEqual([sessionId]);
  await s.says(sessionId, { type: "error", message: "stopped" });
  await expect(s.hold()).rejects.toMatchObject(refusedBy([{ ...still(), runId }]));
  await s.says(sessionId, { type: "session-ended" });
  expect(await s.hold()).toEqual({ held: true });
});

test("a session whose runner never came back stops counting after longer than a turn lasts, or once the runner is revoked", async () => {
  const s = await setup();
  const runId = await s.make("button");
  await s.started(1);
  s.runner.online = false;
  await s.engine.stopRun(runId);
  const later = (ms: number) => ({ ...s.context, now: () => new Date(Date.now() + ms) }) as never;
  const left = (ms: number) => call(router.organization.workLeft, { workspaceId: s.context.workspaceId }, { context: later(ms) });
  expect((await left(OPEN_SESSION_MS - 60_000)).atWork).toEqual([{ ...still(), runId }]);
  expect((await left(OPEN_SESSION_MS + 60_000)).atWork).toEqual([]);
  await s.db.update(schema.runners).set({ revokedAt: new Date(), tokenHash: null }).where(eq(schema.runners.id, s.runnerId));
  expect((await s.left()).atWork).toEqual([]);
});

test("getting ready ends an idle chat's session and says so in the chat, which goes on after a cancel", async () => {
  const s = await setup();
  const { runId, sessionId } = await idleChat(s);
  // Not getting ready: nothing ends it.
  await s.engine.endIdleChats(new Date());
  expect(s.stops()).toEqual([]);

  await s.ready();
  await s.engine.idle();
  expect(s.stops()).toEqual([sessionId]);
  expect((await s.left()).atWork).toEqual([still()]);
  await expect(s.hold()).rejects.toMatchObject(refusedBy([still()]));
  // Its CLI's own last words fail nothing.
  await s.says(sessionId, { type: "error", message: "stopped" }, { type: "session-ended" });
  expect((await s.left()).atWork).toEqual([]);
  expect(await s.step(runId)).toMatchObject({ status: "running", turnStatus: "idle", resumeAfterSession: null });
  const said = await s.db.select().from(schema.messages).where(eq(schema.messages.runId, runId)).orderBy(asc(schema.messages.position));
  expect(said.map((m) => [m.role, m.result])).toEqual([
    ["assistant", null],
    ["tool", { kind: "event", event: "session-ended" }],
  ]);
  const paused = await s.db.select().from(schema.audit).where(eq(schema.audit.action, "job.paused"));
  expect(paused.map((a) => [a.jobId, a.details])).toEqual([[runId, { reason: "move" }]]);

  // Once, however often it is asked.
  await s.ready();
  expect(s.stops()).toEqual([sessionId]);
  expect(await s.hold()).toEqual({ held: true });
  await setHeld(s.context, false);

  // It goes on: its next message finds no session there, and starts one that resumes the conversation.
  await s.engine.sendChat(runId, "And now?");
  await s.engine.idle();
  await s.says(sessionId, { type: "error", kind: "not-running", message: "not running" });
  expect(await s.started(2)).toMatchObject({ resumeCliSessionId: "history", prompt: expect.stringContaining("And now?") });
});

test("a message sent as getting ready ends its chat's session starts the next one once that has ended, after a cancel too", async () => {
  const s = await setup();
  const { runId, sessionId } = await idleChat(s);
  await s.ready();
  await s.engine.idle();
  await s.cancel();
  await s.engine.sendChat(runId, "Go on.");
  await s.engine.idle();
  // Never to the session that ends, which would lose it.
  expect(s.sent.some((m) => m.type === "session.send")).toBe(false);
  await s.says(sessionId, { type: "session-ended" });
  expect(await s.started(2)).toMatchObject({ resumeCliSessionId: "history", prompt: expect.stringContaining("Go on.") });
});

test("a chat that goes idle while its workspace gets ready has its session ended at the next tick, and one at work goes on", async () => {
  const s = await setup();
  const runId = await s.make("chat");
  const { sessionId } = await s.started(1);
  await s.says(sessionId, { type: "turn-start", turnId: "t1", interruptible: true });
  await s.ready();
  const tick = () => inScope(SYSTEM, () => s.engine.endIdleChats(new Date())).then(() => s.engine.idle());
  await tick();
  expect(s.stops()).toEqual([]);
  expect((await s.left()).atWork).toEqual([{ kind: "job", name: "Clerk" }]);
  await s.says(sessionId, { type: "turn-end", turnId: "t1" });
  await tick();
  expect(s.stops()).toEqual([sessionId]);
  expect(await s.step(runId)).toMatchObject({ status: "running" });
});

test("before getting ready, the idle chats are counted, and those that left something in the background are named", async () => {
  const s = await setup();
  await idleChat(s);
  expect((await s.left()).idle).toEqual({ count: 1, background: [] });
  const background: HarnessEvent = { type: "tool", name: "Bash", status: "started", args: [{ name: "run_in_background", value: "true" }] };
  for (const during of [
    [background, { type: "tool", name: "Bash", status: "done" }],
    [{ type: "tool", name: "Task", status: "started" }],
  ] as HarnessEvent[][]) {
    const other = await setup();
    await idleChat(other, during);
    expect((await other.left()).idle).toEqual({ count: 1, background: [{ name: "Clerk", runner: "Laptop" }] });
  }
});

test("Stop tells an idle chat's session again to end, and keeps its conversation", async () => {
  const s = await setup();
  const { runId, sessionId } = await idleChat(s);
  await s.ready();
  await s.engine.idle();
  // It was told once; Stop tells it again, and the conversation stays.
  expect(await s.stopWork()).toEqual({ stopped: 1 });
  await s.engine.idle();
  expect(s.stops()).toEqual([sessionId, sessionId]);
  expect(await s.step(runId)).toMatchObject({ status: "running" });
});

test("a runner back without an idle chat's session says it is gone: nothing of it is at work", async () => {
  const s = await setup();
  await idleChat(s);
  await s.engine.reconcile(s.runnerId, [], "conn_2");
  expect(await s.hold()).toEqual({ held: true });
});
