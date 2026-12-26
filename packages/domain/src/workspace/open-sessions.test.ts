import type { HarnessEvent, ServerToRunner } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import * as schema from "../db/schema.ts";
import { currentScope, inScope, SYSTEM } from "../db/scope.ts";
import { CloudRunner } from "../cloud/runner.ts";
import { fakeModel, say } from "../cloud/test-model.ts";
import { CliHarnessAdapter, createEngine } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { STOPPED_BY_MOVE, STOPPED_FOR_CANCELLED_MOVE } from "../engine/errors.ts";
import { startExport } from "../exports/start.ts";
import { router } from "../rpc/router.ts";
import { RunnerHub } from "../runners/hub.ts";
import { asCli, contained, ownerContext, personContext, recordingHub, runnerWithClis, setHeld } from "../runners/test-support.ts";
import { startedJob, waitFor } from "../runners/test-support-runner.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "./authorize.ts";
import { listSessions } from "./open-sessions.ts";
import { READY_MS } from "./readying.ts";

// A runner's session is at work from its start until its runner says it is gone, whatever it does and whatever became of its Job
// (`workspace/open-sessions.ts`): on the CLI adapter itself, over a hub that records what it writes.

type Owner = Awaited<ReturnType<typeof ownerContext>>;

/** `context`'s requests, naming its workspace. */
const naming = <C extends Owner>(context: C): C => ({
  ...context,
  headers: new Headers({ cookie: context.headers.get("cookie")!, [ORGANIZATION_HEADER]: context.organizationId, [WORKSPACE_HEADER]: context.workspaceId }),
});

async function setup() {
  const owner = await ownerContext();
  const { db } = owner;
  const sent: ServerToRunner[] = [];
  const runner = { online: true };
  const online = () => runner.online;
  const hub = Object.assign(recordingHub(sent, online), { disconnect: () => (runner.online = false) });
  const engine = new Engine(db, new CliHarnessAdapter(db, hub, owner.secrets), undefined, undefined, undefined, owner.secrets);
  onTestFinished(() => engine.stop());
  const context = naming({ ...owner, engine, hub } as unknown as Owner);
  const { runnerId } = await runnerWithClis(context, "Laptop");
  await contained(db, runnerId);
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
  /** The runner is back, with these sessions: its hello, then its catch-up. */
  const hello = async (...sessions: string[]) => {
    runner.online = true;
    await db.transaction((tx) => listSessions(tx, runnerId, sessions, true));
    await engine.reconcile(
      runnerId,
      sessions.map((id) => ({ id, received: 1 })),
      "conn_2",
    );
    await engine.idle();
  };
  const tick = async (now = new Date()) => {
    await inScope(SYSTEM, () => engine.endAtRest(now));
    await engine.idle();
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
    release: async () => {
      await call(router.organization.confirm, { password: "correct horse battery" }, { context });
      return call(router.organization.releaseWorkspace, at, { context });
    },
    markGone: () => call(router.organization.markRunnerGone, { ...at, runnerId }, { context }),
  };
  return { context, db, engine, runner, runnerId, agent, sent, says, started, make, stops, step, hello, tick, ...procedures };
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

const still = (runId?: string) => ({ kind: "session", ...(runId ? { runId } : {}), name: "Clerk", runner: "Laptop" });
const runnerIs = (s: { runnerId: string }, why: string) => ({ kind: "runner", runnerId: s.runnerId, name: "Laptop", why });
/** The rows of the run's history: each one's role, and what it shows. */
const history = async (s: Awaited<ReturnType<typeof setup>>, runId: string) =>
  (await s.db.select().from(schema.messages).where(eq(schema.messages.runId, runId)).orderBy(asc(schema.messages.position))).map((m) => [m.role, m.result]);
const ENDED = ["tool", { kind: "event", event: "session-ended" }];
const refusedBy = (atWork: unknown[]) => ({ code: "CONFLICT", data: { key: "workspace.atWork", atWork } });

/** A workflow whose first step handed in its outputs, its turn going on, and whose second one runs. */
async function handedIn({ context, agent, engine, started, says }: Awaited<ReturnType<typeof setup>>) {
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
  const runId = await engine.startRun(workflow.id);
  const first = await started(1);
  await says(first.sessionId, { type: "outputs-accepted", values: { x: "1" } });
  return { runId, first, second: await started(2) };
}

test("a step that handed back its outputs succeeds; its session, and one whose result came, is told to end and is at work until its runner says it is gone", async () => {
  const s = await setup();
  const { runId, first, second } = await handedIn(s);
  await s.says(second.sessionId, { type: "result", text: "Done." });
  const [run] = await s.db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  expect(run!.status).toBe("succeeded");

  const draft = { kind: "session", runId, name: "Draft", runner: "Laptop" };
  await expect(s.hold()).rejects.toMatchObject(refusedBy([draft, draft]));
  expect(s.stops()).toEqual([second.sessionId]);
  await s.says(first.sessionId, { type: "result", text: "And done." });
  expect(s.stops()).toEqual([second.sessionId, first.sessionId]);
  await expect(s.hold()).rejects.toMatchObject(refusedBy([draft, draft]));
  await s.says(second.sessionId, { type: "session-ended" });
  await expect(s.hold()).rejects.toMatchObject(refusedBy([draft]));
  await s.says(first.sessionId, { type: "session-ended" });
  expect(await s.hold()).toEqual({ held: true });
});

test("a Job stopped while its runner is away is at work until its runner, back, says its session ended", async () => {
  const s = await setup();
  const runId = await s.make("button");
  const { sessionId } = await s.started(1);
  s.runner.online = false;
  expect(await s.stopWork()).toEqual({ stopped: 1 });
  await s.engine.idle();
  const [run] = await s.db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  expect(run).toMatchObject({ status: "failed", error: STOPPED_BY_MOVE });
  await expect(s.hold()).rejects.toMatchObject(refusedBy([still(runId), runnerIs(s, "away")]));
  expect(s.stops()).toEqual([]);

  // Back with it, it is told to end. Its error, said at once, ends nothing by itself.
  await s.hello(sessionId);
  expect(s.stops()).toEqual([sessionId]);
  await s.says(sessionId, { type: "error", message: "Stopped" });
  await expect(s.hold()).rejects.toMatchObject(refusedBy([still(runId)]));
  await s.says(sessionId, { type: "session-ended" });
  expect(await s.hold()).toEqual({ held: true });
});

test("a runner away for days blocks a hold until it is marked gone, which revokes it: nothing it says then counts", async () => {
  const s = await setup();
  const runId = await s.make("button");
  const { sessionId } = await s.started(1);
  s.runner.online = false;
  const later = { ...s.context, now: () => new Date(Date.now() + 3 * 24 * 3600_000) } as never;
  const left = () => call(router.organization.workLeft, { workspaceId: s.context.workspaceId }, { context: later });
  expect((await left()).atWork).toEqual([still(runId), runnerIs(s, "away")]);
  await expect(call(router.organization.holdWorkspace, { workspaceId: s.context.workspaceId }, { context: later })).rejects.toMatchObject({ code: "CONFLICT" });

  // Its harness uses it, which keeps it from being revoked otherwise.
  await expect(call(router.runners.revoke, { runnerId: s.runnerId }, { context: s.context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await s.markGone()).toEqual({ revoked: true });
  expect(await s.db.select({ at: schema.runners.revokedAt, token: schema.runners.tokenHash }).from(schema.runners)).toEqual([
    { at: expect.any(Date), token: null },
  ]);
  expect(await s.step(runId)).toMatchObject({ status: "failed" });
  await expect(s.markGone()).rejects.toMatchObject({ code: "NOT_FOUND" });
  await s.says(sessionId, { type: "result", text: "Done after all." });
  expect(await s.step(runId)).toMatchObject({ status: "failed", outputs: null });
  expect((await s.left()).atWork).toEqual([]);
  expect(await s.hold()).toEqual({ held: true });
});

test("a hold waits for the first hello of a runner whose sessions aren't known, which lists them", async () => {
  const s = await setup();
  const runId = await s.make("button");
  const { sessionId } = await s.started(1);
  // As an upgrade leaves it: live, and nowhere listed.
  await s.db.update(schema.runners).set({ openSessions: null });
  await expect(s.hold()).rejects.toMatchObject(refusedBy([runnerIs(s, "unknown")]));
  // What is said of one session doesn't tell of the others.
  await s.says(sessionId, { type: "tool", name: "Bash", status: "started", args: [{ name: "run_in_background", value: "true" }] });
  await expect(s.hold()).rejects.toMatchObject(refusedBy([runnerIs(s, "unknown")]));

  await s.hello(sessionId, "ses_unknown");
  expect(s.stops()).toEqual(["ses_unknown"]);
  await expect(s.hold()).rejects.toMatchObject(refusedBy([still(runId), { ...still(), name: "" }]));
  await s.says("ses_unknown", { type: "session-ended" });
  await s.says(sessionId, { type: "result", text: "Done." }, { type: "session-ended" });
  expect(await s.hold()).toEqual({ held: true });
});

test("a runner without containers blocks a hold, connected or not, its sessions gone or not, until it is marked gone", async () => {
  const s = await setup();
  await contained(s.db, s.runnerId, false);
  await expect(s.hold()).rejects.toMatchObject(refusedBy([runnerIs(s, "bare")]));
  s.runner.online = false;
  await expect(s.hold()).rejects.toMatchObject(refusedBy([runnerIs(s, "bare")]));
  expect((await s.left()).atWork).toEqual([runnerIs(s, "bare")]);
  expect(await s.markGone()).toEqual({ revoked: true });
  expect(await s.hold()).toEqual({ held: true });
});

test("placing a hold ends no session: it is refused with those that are live, at work or not", async () => {
  const s = await setup();
  const { runId, sessionId } = await idleChat(s);
  await expect(s.hold()).rejects.toMatchObject(refusedBy([still()]));
  await s.tick();
  expect(s.stops()).toEqual([]);
  expect(await s.step(runId)).toMatchObject({ sessionId, resumeAfterSession: null });
  expect(await history(s, runId)).not.toContainEqual(ENDED);
});

test("getting ready ends an idle chat's session and says so in the chat, which goes on after a cancel", async () => {
  const s = await setup();
  const { runId, sessionId } = await idleChat(s);
  await s.ready();
  await s.engine.idle();
  expect(s.stops()).toEqual([sessionId]);
  expect((await s.left()).atWork).toEqual([still()]);
  await expect(s.hold()).rejects.toMatchObject(refusedBy([still()]));
  // Its CLI's own last words fail nothing.
  await s.says(sessionId, { type: "error", message: "Stopped" });
  await expect(s.hold()).rejects.toMatchObject(refusedBy([still()]));
  await s.says(sessionId, { type: "session-ended" });
  expect((await s.left()).atWork).toEqual([]);
  expect(await s.step(runId)).toMatchObject({ status: "running", turnStatus: "idle", resumeAfterSession: { sessionId, ended: true } });
  expect(await history(s, runId)).toEqual([["assistant", null], ENDED]);
  const paused = await s.db.select().from(schema.audit).where(eq(schema.audit.action, "job.paused"));
  expect(paused.map((a) => [a.jobId, a.details])).toEqual([[runId, { reason: "move" }]]);

  // Once, however often it is asked.
  await s.ready();
  expect(s.stops()).toEqual([sessionId]);
  expect(await s.hold()).toEqual({ held: true });
  await setHeld(s.context, false);

  // It goes on: its next message starts a session that resumes the conversation.
  await s.engine.sendChat(runId, "And now?");
  await s.engine.idle();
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

test("a session in its turn ends as that turn does while its workspace gets ready, and a turn its CLI began by itself since ends with it, in the same line", async () => {
  const s = await setup();
  const runId = await s.make("chat");
  const { sessionId } = await s.started(1);
  await s.says(sessionId, { type: "cli-session", cliSessionId: "history" }, { type: "turn-start", turnId: "t1", interruptible: true });
  await s.ready();
  await s.tick();
  expect(s.stops()).toEqual([]);
  expect((await s.left()).atWork).toEqual([still()]);
  // No tick in between: told as its turn's end is handled.
  await s.says(sessionId, { type: "turn-end", turnId: "t1" });
  expect(s.stops()).toEqual([sessionId]);

  await s.says(
    sessionId,
    { type: "turn-start", turnId: "t2", interruptible: true },
    { type: "text", delta: "The build " },
    { type: "question", questionId: "rq_1", payload: { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false } },
    { type: "error", message: "Stopped" },
  );
  await expect(s.hold()).rejects.toMatchObject(refusedBy([still()]));
  await s.says(sessionId, { type: "session-ended" });
  expect(await s.step(runId)).toMatchObject({ status: "running", turnStatus: "idle" });
  expect(await history(s, runId)).toEqual([ENDED, ["assistant", null]]);
  expect(await s.db.select().from(schema.questions)).toEqual([]);
  expect(await s.hold()).toEqual({ held: true });
});

const BACKGROUND: HarnessEvent[] = [
  { type: "tool", name: "Bash", status: "started", args: [{ name: "run_in_background", value: "true" }] },
  { type: "tool", name: "Bash", status: "done" },
];

test.each(["button", "chat"] as const)(
  "a session (%s) that waits for an answer with something in the background is at work; getting ready ends it, and its question stays pending until it is answered, which starts the next one",
  async (placement) => {
    const s = await setup();
    const runId = await s.make(placement);
    const { sessionId } = await s.started(1);
    const payload = { kind: "permission", toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false } as const;
    await s.says(sessionId, { type: "cli-session", cliSessionId: "history" }, { type: "turn-start", turnId: "t1", interruptible: true }, ...BACKGROUND);
    await s.says(sessionId, { type: "question", questionId: "rq_1", payload });
    const listed = still(placement === "button" ? runId : undefined);
    await expect(s.hold()).rejects.toMatchObject(refusedBy([listed]));

    await s.ready();
    await s.engine.idle();
    expect(s.stops()).toEqual([sessionId]);
    await s.says(sessionId, { type: "error", message: "Stopped" });
    await expect(s.hold()).rejects.toMatchObject(refusedBy([listed]));
    await s.says(sessionId, { type: "session-ended" });
    expect((await s.left()).atWork).toEqual([]);

    await s.cancel();
    // What a cancel, a restart or its runner's return goes over again starts nothing: it still waits.
    await s.engine.redrainReleased(new Date());
    await s.hello();
    const [question] = await s.db.select().from(schema.questions);
    expect(question).toMatchObject({ status: "pending" });
    expect(await s.step(runId)).toMatchObject({ status: "waiting" });
    expect(s.sent.filter((m) => m.type === "session.start")).toHaveLength(1);

    await s.engine.answer(question!.id, { kind: "permission", decision: "allow" });
    await s.engine.idle();
    expect(await s.started(2)).toMatchObject({ resumeCliSessionId: "history" });
    expect(s.sent.some((m) => m.type === "session.answer")).toBe(false);
    expect(await s.step(runId)).toMatchObject({ status: "running", resumeAfterSession: null });
  },
);

test("an answer given while its session is ending waits for its end, then goes with the next one", async () => {
  const s = await setup();
  const runId = await s.make("button");
  const { sessionId } = await s.started(1);
  await s.says(sessionId, { type: "cli-session", cliSessionId: "history" });
  await s.says(sessionId, { type: "question", questionId: "rq_1", payload: { kind: "permission", toolName: "Bash", input: {}, canAlwaysAllow: false } });
  await s.ready();
  const [question] = await s.db.select().from(schema.questions);
  await s.engine.answer(question!.id, { kind: "permission", decision: "allow" });
  await s.engine.idle();
  expect(s.sent.some((m) => m.type === "session.answer")).toBe(false);
  await s.says(sessionId, { type: "error", message: "Stopped" }, { type: "session-ended" });
  expect(await s.started(2)).toMatchObject({ resumeCliSessionId: "history" });
  // It is at work again, and an end of the former that comes late takes nothing off the list.
  await s.says(sessionId, { type: "turn-start", turnId: "t2", interruptible: false });
  expect((await s.left()).atWork).toEqual([still(runId)]);
});

test("before getting ready, the sessions that left something in the background are named", async () => {
  const s = await setup();
  await idleChat(s);
  expect((await s.left()).background).toEqual([]);
  const other = await setup();
  await idleChat(other, BACKGROUND);
  expect((await other.left()).background).toEqual([{ name: "Clerk", runner: "Laptop" }]);
});

test("Stop ends a chat's turn, which says that the move did, and the conversation goes on with its next message", async () => {
  const s = await setup();
  const runId = await s.make("chat");
  const { sessionId } = await s.started(1);
  await s.says(sessionId, { type: "cli-session", cliSessionId: "history" }, { type: "turn-start", turnId: "t1", interruptible: true });
  await s.ready();
  expect(await s.stopWork()).toEqual({ stopped: 1 });
  await s.engine.idle();
  expect(s.stops()).toEqual([sessionId]);
  expect(await s.step(runId)).toMatchObject({ status: "failed", error: STOPPED_BY_MOVE });
  await s.says(sessionId, { type: "session-ended" });
  await s.cancel();
  await s.engine.sendChat(runId, "Again.", undefined, [], true);
  await s.engine.idle();
  await s.says(sessionId, { type: "session-ended" });
  expect(await s.started(2)).toMatchObject({ prompt: expect.stringContaining("Again.") });
});

test("Stop tells an idle chat's session again to end, and keeps its conversation", async () => {
  const s = await setup();
  const { runId, sessionId } = await idleChat(s);
  await s.ready();
  await s.engine.idle();
  // It was told as it got ready; Stop tells it again, and the conversation stays.
  s.sent.length = 0;
  expect(await s.stopWork()).toEqual({ stopped: 0 });
  await s.engine.idle();
  expect(s.stops()).toEqual([sessionId]);
  expect(await s.step(runId)).toMatchObject({ status: "running" });
});

test("each pass of getting ready tells a session again to end, while its runner lists it", async () => {
  const s = await setup();
  const { sessionId } = await idleChat(s);
  s.runner.online = false;
  await s.ready();
  await s.engine.idle();
  expect(s.stops()).toEqual([]);
  s.runner.online = true;
  await s.tick();
  await s.tick();
  expect(s.stops()).toEqual([sessionId, sessionId]);
  await s.says(sessionId, { type: "session-ended" });
  await s.tick();
  expect(s.stops()).toEqual([sessionId, sessionId]);
});

test("a step that handed in its outputs keeps its last turn while its workspace gets ready, for as long as others have; Stop ends it at once", async () => {
  const s = await setup();
  const { first } = await handedIn(s);
  await s.ready();
  await s.tick();
  expect(s.stops()).toEqual([]);
  await s.tick(new Date(Date.now() + READY_MS + 1000));
  expect(s.stops()).toEqual([first.sessionId]);

  const other = await setup();
  const { first: handed, second } = await handedIn(other);
  await other.ready();
  await other.stopWork();
  await other.engine.idle();
  expect(other.stops().sort()).toEqual([handed.sessionId, second.sessionId].sort());
});

test("what ends sessions to move a workspace runs in that workspace's scope, whoever asks", async () => {
  const s = await setup();
  const scopes: unknown[] = [];
  const stop = vi.spyOn(CliHarnessAdapter.prototype, "stop").mockImplementation(async () => (scopes.push(currentScope()), true));
  onTestFinished(() => stop.mockRestore());
  const { organizationId, workspaceId } = s.context;
  await idleChat(s);
  // First as it is told to end, then again, by the owner and by a tick.
  await s.ready();
  await s.ready();
  await s.tick();
  expect(scopes).toHaveLength(3);
  for (const scope of scopes) expect(scope).toMatchObject({ organizationId, workspaceId });
});

test("a Job stopped by a move says so, and once that move is cancelled, that it can be run again here; one an earlier move stopped stays as it is", async () => {
  const s = await setup();
  const said = async (runId: string) => [(await s.db.select().from(schema.runs).where(eq(schema.runs.id, runId)))[0]!.error, (await s.step(runId)).error];
  const stopped = async (n: number) => {
    const runId = await s.make("button");
    const { sessionId } = await s.started(n);
    await s.stopWork();
    await s.says(sessionId, { type: "session-ended" });
    return runId;
  };
  await s.ready();
  await s.cancel();
  const moved = await s.make("button");
  const { sessionId } = await s.started(1);
  await s.engine.stopRun(moved, "stopped-move");
  await s.says(sessionId, { type: "session-ended" });

  const job = await s.make("button");
  const second = await s.started(2);
  await s.ready();
  await s.stopWork();
  await s.says(second.sessionId, { type: "session-ended" });
  expect(await said(job)).toEqual([STOPPED_BY_MOVE, STOPPED_BY_MOVE]);
  await s.cancel();
  expect(await said(job)).toEqual([STOPPED_FOR_CANCELLED_MOVE, STOPPED_FOR_CANCELLED_MOVE]);
  expect(await said(moved)).toEqual([STOPPED_BY_MOVE, STOPPED_BY_MOVE]);
  // A stop that was still under way as the owner cancelled.
  const late = await stopped(3);
  expect(await said(late)).toEqual([STOPPED_FOR_CANCELLED_MOVE, STOPPED_FOR_CANCELLED_MOVE]);
});

test("each step of a move asked by another organization's owner, a plain member of this one, is refused before it does anything", async () => {
  const s = await setup();
  const { context, db, runnerId } = s;
  const { sessionId } = await idleChat(s);
  const job = await s.make("button");
  const { sessionId: busy } = await s.started(2);
  const olga = await personContext(context, "olga", "member");
  await db.insert(schema.organizations).values({ id: "org_b" });
  await db.insert(schema.organizationMembers).values({ organizationId: "org_b", userId: "olga", role: "owner" });
  const outsider = { ...olga, headers: new Headers({ cookie: olga.headers.get("cookie")!, [ORGANIZATION_HEADER]: "org_b" }) };
  const { readyWorkspace, workLeft, stopAtWork, cancelReadying, markRunnerGone, holdWorkspace, releaseWorkspace, exportPlan } = router.organization;
  const input = { workspaceId: context.workspaceId, runnerId, purpose: "move", passphrase: "a passphrase of olga's" };
  // Confirmed as themselves, which an export and a release ask for: only whose workspace it is refuses them.
  await call(router.organization.confirm, { password: "olga's password" }, { context: outsider });
  const steps = { readyWorkspace, workLeft, stopAtWork, cancelReadying, markRunnerGone, holdWorkspace, releaseWorkspace, exportPlan, startExport };
  const { workspaces, runners, runs, stepRuns, messages, questions, audit } = schema;
  const all = async () => {
    const rows = [];
    for (const table of [workspaces, runners, runs, stepRuns, messages, questions, audit]) rows.push(await db.select().from(table).orderBy(asc(table.id)));
    return [rows, [...s.sent]];
  };
  const refused = async () => {
    const before = await all();
    for (const [name, step] of Object.entries(steps)) {
      await expect(call(step as never, input as never, { context: outsider as never }), name).rejects.toMatchObject({ code: "NOT_FOUND" });
      await s.engine.idle();
      expect(await all(), name).toEqual(before);
    }
  };
  // A session at rest and one in its turn, then a workspace that gets ready, then a held one: each step has something to do in one of them.
  await refused();
  await s.ready();
  await s.engine.idle();
  await refused();
  await s.stopWork();
  await s.says(sessionId, { type: "session-ended" });
  await s.says(busy, { type: "session-ended" });
  expect(await s.step(job)).toMatchObject({ error: STOPPED_BY_MOVE });
  await s.hold();
  await refused();
});

test("a Job stopped by a move says, once its workspace is released, that it can be run again here", async () => {
  const s = await setup();
  const runId = await s.make("button");
  const { sessionId } = await s.started(1);
  const said = async () => [(await s.db.select().from(schema.runs).where(eq(schema.runs.id, runId)))[0]!.error, (await s.step(runId)).error];
  await s.ready();
  await s.stopWork();
  await s.says(sessionId, { type: "session-ended" });
  await s.hold();
  expect(await said()).toEqual([STOPPED_BY_MOVE, STOPPED_BY_MOVE]);
  await s.release();
  expect(await said()).toEqual([STOPPED_FOR_CANCELLED_MOVE, STOPPED_FOR_CANCELLED_MOVE]);
});

test("a Job that finished while its runner was away is at work until all its runner brings back is in: a hold right after the hello is refused, and the Job then has its result", async () => {
  const s = await startedJob();
  const { db, workspaceId } = s.context;
  const context = naming(s.context);
  const hold = () => call(router.organization.holdWorkspace, { workspaceId }, { context });
  const run = async () => (await db.select().from(schema.runs).where(eq(schema.runs.id, s.runId)))[0]!;
  // Back with nothing running, and two events to say again: its result, and its session's end.
  s.machine.clis = { claude: "2.1.337", sandboxed: true };
  s.machine.lastSeq = s.machine.seq + 2;
  let back!: ReturnType<typeof s.runner>;
  const online = s.reconnect([], (runner) => (back = runner));
  await waitFor(async () => expect((await db.select({ clis: schema.runners.clis }).from(schema.runners))[0]!.clis).toMatchObject(s.machine.clis!));
  // Connected, not caught up: never told as away, which would offer to mark it gone, and lose the result it brings.
  expect(s.context.hub.isOnline(s.runnerId)).toBe(false);
  const listed = refusedBy([{ kind: "session", runId: s.runId, name: "Agent", runner: "Workstation" }]);
  await expect(hold()).rejects.toMatchObject(listed);
  expect((await run()).status).toBe("running");

  back.emit(s.sessionId, { type: "result", text: "All done." });
  await waitFor(async () => expect((await run()).status).toBe("succeeded"));
  await expect(hold()).rejects.toMatchObject(listed);
  back.emit(s.sessionId, { type: "session-ended" });
  await online;
  expect(await hold()).toEqual({ held: true });
  expect(await run()).toMatchObject({ status: "succeeded" });
  expect(JSON.stringify((await s.row()).outputs)).toContain("All done.");
});

test("a session whose runner is connected to another process is ended by getting ready started on this one, through the adapter, at each pass until it has", async () => {
  const s = await startedJob({ chat: true });
  const { db, secrets, workspaceId } = s.context;
  await contained(db, s.runnerId);
  s.runner().emit(s.sessionId, { type: "turn-start", turnId: "t1", interruptible: true });
  s.runner().emit(s.sessionId, { type: "turn-end", turnId: "t1" });
  await waitFor(async () => expect(await s.row()).toMatchObject({ turnStatus: "idle", working: false }));

  // This process holds no runner's connection. Its adapter carries a stop to the one that does, as an install of several processes has it do.
  const hub = new RunnerHub(db);
  onTestFinished(() => hub.close());
  const there = new CliHarnessAdapter(db, s.context.hub, secrets);
  const adapter = new CliHarnessAdapter(db, hub, secrets);
  const { stop } = adapter;
  adapter.stop = async (...of) => (await stop.apply(adapter, of)) || there.stop(...of);
  const engine = new Engine(db, adapter, undefined, undefined, undefined, secrets);
  onTestFinished(() => engine.stop());
  const context = naming({ ...s.context, hub, engine } as Owner);
  const told = () => s.machine.frames.filter((type) => type === "session.stop").length;

  await call(router.organization.readyWorkspace, { workspaceId }, { context });
  await waitFor(() => expect(told()).toBe(1));
  await inScope(SYSTEM, () => engine.endAtRest(new Date()));
  await waitFor(() => expect(told()).toBe(2));
  const hold = () => call(router.organization.holdWorkspace, { workspaceId }, { context });
  await expect(hold()).rejects.toMatchObject({ code: "CONFLICT" });
  s.runner().emit(s.sessionId, { type: "session-ended" });
  await waitFor(async () => expect((await db.select({ open: schema.runners.openSessions }).from(schema.runners))[0]!.open).toEqual({}));
  expect(await hold()).toEqual({ held: true });
});

test("a runner back without an idle chat's session says it is gone: nothing of it is at work", async () => {
  const s = await setup();
  await idleChat(s);
  await s.hello();
  expect(await s.hold()).toEqual({ held: true });
});

/** Starts a chat whose sessions Dispand runs: its Job. */
async function cloudChat(context: Owner) {
  const cloud = { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" };
  const harness = await call(router.harnesses.create, cloud as never, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  const chat = { agentId: agent.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "chat" } } as const;
  const trigger = await call(router.triggers.create, chat, { context });
  return context.engine.startJob(trigger.id, context.ownerId);
}

test("a session Dispand runs is at work until it ended, between turns too: a hold ends none, and getting ready ends it as any other", async () => {
  const base = await ownerContext();
  const model = fakeModel(say("Hello."), say("Again."));
  const engine = createEngine(base.db, base.hub, base.secrets, base.dataEvents, { client: model.client });
  onTestFinished(() => engine.stop());
  const context = naming({ ...base, engine });
  const runId = await cloudChat(context);
  const step = async () => (await base.db.select().from(schema.stepRuns).where(isNotNull(schema.stepRuns.sessionId)))[0]!;
  const idle = () => vi.waitFor(async () => expect(await step()).toMatchObject({ turnStatus: "idle", working: false }));
  await idle();
  await engine.idle();
  const at = { workspaceId: context.workspaceId };
  const hold = () => call(router.organization.holdWorkspace, at, { context });
  await expect(hold()).rejects.toMatchObject(refusedBy([{ kind: "session", name: "Clerk" }]));

  await call(router.organization.readyWorkspace, at, { context });
  await engine.idle();
  expect((await call(router.organization.workLeft, at, { context })).atWork).toEqual([]);
  expect(await step()).toMatchObject({ status: "running", resumeAfterSession: { ended: true } });
  await call(router.organization.cancelReadying, at, { context });

  // A restart finds nothing to go on with; its next message does, on the same transcript.
  await engine.recover();
  await engine.idle();
  expect(model.inputs).toHaveLength(1);
  await engine.sendChat(runId, "And now?");
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  expect(JSON.stringify(model.inputs[1]!.items)).toContain("Hello.");
  await idle();
  await expect(hold()).rejects.toMatchObject(refusedBy([{ kind: "session", name: "Clerk" }]));
  await call(router.organization.readyWorkspace, at, { context });
  await engine.idle();
  expect(await hold()).toEqual({ held: true });
});

test("a session Dispand runs whose Job is over, left open by a crash, is ended by getting ready in its workspace's scope", async () => {
  const base = await ownerContext();
  const engine = createEngine(base.db, base.hub, base.secrets, base.dataEvents, { client: fakeModel(say("Hello.")).client });
  onTestFinished(() => engine.stop());
  const context = naming({ ...base, engine });
  await cloudChat(context);
  await vi.waitFor(async () => expect((await base.db.select().from(schema.stepRuns))[0]).toMatchObject({ turnStatus: "idle", working: false }));
  await engine.idle();
  await base.db.update(schema.stepRuns).set({ status: "failed" });
  await base.db.update(schema.runs).set({ status: "failed" });
  const at = { workspaceId: context.workspaceId };
  await expect(call(router.organization.holdWorkspace, at, { context })).rejects.toMatchObject(refusedBy([{ kind: "session", name: "Clerk" }]));

  const scopes: unknown[] = [];
  const { stop } = CloudRunner.prototype;
  const spy = vi.spyOn(CloudRunner.prototype, "stop").mockImplementation(function (this: CloudRunner, ...of) {
    scopes.push(currentScope());
    return stop.apply(this, of);
  });
  onTestFinished(() => spy.mockRestore());
  await call(router.organization.readyWorkspace, at, { context });
  await engine.idle();
  expect(scopes).toEqual([expect.objectContaining(at)]);
  expect(await call(router.organization.holdWorkspace, at, { context })).toEqual({ held: true });
});

test("the end of a personal session's former worker, said once its next start was received, takes nothing off the list", async () => {
  const s = await setup();
  const runId = await s.make("chat");
  const { sessionId } = await s.started(1);
  const placement = { kind: "personal", enrollmentId: "enr_1", actorId: s.context.ownerId } as const;
  await s.db.update(schema.stepRuns).set({ placement }).where(eq(schema.stepRuns.sessionId, sessionId));
  expect(await s.step(runId)).toMatchObject({ working: true, startDeliveredAt: expect.any(Date) });
  await s.says(sessionId, { type: "session-ended" });
  await expect(s.hold()).rejects.toMatchObject(refusedBy([still()]));
});
