import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { agentTools, runs, stepRuns, tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { launchedStep, pendingQuestion } from "../runners/test-support.ts";
import { type Numbered, startedJob, waitFor } from "../runners/test-support-runner.ts";
import { narrowServers } from "./cli-harness.ts";
import type { PlaceWork } from "./places.ts";

// A runner session's tool permissions only narrow: each update is narrowed against what the session last had
// (`step_runs.narrowed`), whenever it was read and whichever connection it goes on, and a start goes only on the
// connection it was built for.

test("an update narrows against what the session had: unasked where both let it, denied where either does, servers both have", () => {
  const stored = [
    { name: "mail", unasked: ["read", "send"], denied: ["purge"] },
    { name: "files", unasked: ["list"] },
  ];
  const current = [
    { name: "mail", unasked: ["read", "draft"], denied: ["send"] },
    { name: "notes", unasked: ["write"] },
  ];
  expect(narrowServers(current, stored)).toEqual([{ name: "mail", unasked: ["read"], denied: ["send", "purge"] }]);
  // Nothing stored yet (a session from before it was kept): what it has now.
  expect(narrowServers(current, null)).toEqual(current);
  // More denials together than an update may name (500): the server goes, denied whole, rather than an update the runner refuses.
  const many = (from: number) => Array.from({ length: 300 }, (_, i) => `action_${from + i}`);
  expect(narrowServers([{ name: "mail", unasked: [], denied: many(0) }], [{ name: "mail", unasked: [], denied: many(300) }])).toEqual([]);
});

/** Lets only `run` run unasked on the Job's agent, straight in its row: no update goes for it. */
const runOnly = (s: Awaited<ReturnType<typeof startedJob>>, run: string[]) =>
  s.context.db
    .update(agentTools)
    .set({ unasked: run })
    .where(and(eq(agentTools.agentId, s.agentId), eq(agentTools.toolId, "tool_mail")));

/** What the session's step stored as its runner session's permissions. */
const stored = async (s: Awaited<ReturnType<typeof startedJob>>, sessionId = s.sessionId) =>
  (await s.context.db.select({ narrowed: stepRuns.narrowed }).from(stepRuns).where(eq(stepRuns.sessionId, sessionId)))[0]?.narrowed;

/** A second Job of the same agent, its session started and taken: its session's id. */
async function secondJob(s: Awaited<ReturnType<typeof startedJob>>) {
  const { runId } = await call(router.jobs.start, { triggerId: s.triggerId }, { context: s.context });
  const step = await launchedStep(s.context.db, runId);
  await waitFor(async () => expect((await s.context.db.select().from(stepRuns).where(eq(stepRuns.id, step.id)))[0]!.startDeliveredAt).not.toBeNull());
  return step.sessionId;
}

/** A promise and what settles it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

test("an update read before a drop goes on no other connection: the next one's catch-up narrows from its own read", async () => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  const engine = s.context.engine as unknown as Record<string, (...args: unknown[]) => Promise<void>>;
  const narrow = engine.narrow!.bind(s.context.engine);
  const reached = gate();
  const release = gate();
  // Read with both actions unasked, then held before it goes.
  vi.spyOn(engine, "narrow").mockImplementationOnce(async (...args) => (reached.open(), await release.opened, narrow(...args)));
  const stale = s.context.engine.narrowSessions(s.agentId);
  await reached.opened;
  await runOnly(s, ["read"]);
  const mark = s.machine.permissions.length;
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  const narrowed = { type: "session.permissions", sessionId: s.sessionId, servers: [{ name: s.server, unasked: ["read"] }] };
  await waitFor(() => expect(s.machine.permissions.slice(mark)).toEqual([narrowed]));
  release.open();
  await stale;
  // A later update, both actions taken, as a barrier: frames keep their order, so a stale one would come before it.
  await runOnly(s, []);
  await s.context.engine.narrowSessions(s.agentId);
  const none = { type: "session.permissions", sessionId: s.sessionId, servers: [{ name: s.server, unasked: [] }] };
  // Read for the connection that dropped, it never reached the new one: only its catch-up's own update, then the barrier.
  await waitFor(() => expect(s.machine.permissions.slice(mark)).toEqual([narrowed, none]));
});

test("an update read on a connection that dropped before it was sent goes on no other: the next one's catch-up confirms the grants", async () => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  const hub = s.context.hub;
  const send = hub.send.bind(hub);
  const reached = gate();
  const release = gate();
  let held = false;
  // Read with both actions unasked, then held right before it is written.
  vi.spyOn(hub, "send").mockImplementation(async (runnerId, msg, on) => {
    if (msg.type === "session.permissions" && !held) {
      held = true;
      reached.open();
      await release.opened;
    }
    return send(runnerId, msg, on);
  });
  const stale = s.context.engine.narrowSessions(s.agentId);
  await reached.opened;
  await runOnly(s, ["read"]);
  const mark = s.machine.permissions.length;
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  release.open();
  await stale;
  // The new connection's catch-up, which waited for the held update's turn, narrows from its own read.
  const narrowed = { type: "session.permissions", sessionId: s.sessionId, servers: [{ name: s.server, unasked: ["read"] }] };
  await waitFor(() => expect(s.machine.permissions.slice(mark)).toContainEqual(narrowed));
  // A later update, both actions taken, as a barrier: frames keep their order, so a stale one would come before it.
  await runOnly(s, []);
  await s.context.engine.narrowSessions(s.agentId);
  // Only the new connection's own narrowing reached it: "send", taken meanwhile, never went out as unasked there.
  const none = { type: "session.permissions", sessionId: s.sessionId, servers: [{ name: s.server, unasked: [] }] };
  await waitFor(() => expect(s.machine.permissions.slice(mark)).toEqual([narrowed, none]));
});

test.each([false, true])(
  "a revocation read before a drop (the runner already away: %s), its action enabled again before the new connection's catch-up, still reaches the session",
  async (away) => {
    const s = await startedJob({ tool: { run: ["read", "send"] } });
    if (away) {
      s.runner().ws.terminate();
      await waitFor(() => expect(s.context.hub.isOnline(s.runnerId)).toBe(false));
    }
    const engine = s.context.engine as unknown as Record<string, (...args: unknown[]) => Promise<void>>;
    const narrow = engine.narrow!.bind(s.context.engine);
    const reached = gate();
    const release = gate();
    // "send" no longer runs unasked: the change's update is read, then held before the session's turn.
    vi.spyOn(engine, "narrow").mockImplementationOnce(async (...args) => (reached.open(), await release.opened, narrow(...args)));
    await runOnly(s, ["read"]);
    const revoked = s.context.engine.narrowSessions(s.agentId);
    await reached.opened;
    // Enabled again, then the runner reconnects: its catch-up reads both actions unasked and confirms them.
    await runOnly(s, ["read", "send"]);
    const mark = s.machine.permissions.length;
    await s.reconnect([{ id: s.sessionId, received: 1 }]);
    const both = { type: "session.permissions", sessionId: s.sessionId, servers: [{ name: s.server, unasked: ["read", "send"] }] };
    await waitFor(() => expect(s.machine.permissions.slice(mark)).toEqual([both]));
    release.open();
    await revoked;
    // Read for the connection that dropped, the revocation goes on the new one from a fresh read narrowed by what it stored.
    const narrowed = { type: "session.permissions", sessionId: s.sessionId, servers: [{ name: s.server, unasked: ["read"] }] };
    await waitFor(() => expect(s.machine.permissions.slice(mark)).toEqual([both, narrowed]));
    expect(await stored(s)).toEqual([{ name: s.server, unasked: ["read"] }]);
  },
);

test("a start built before a drop isn't written on the next connection: it goes again under its number, built anew", async () => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  const write = s.context.hub.sendInput.bind(s.context.hub);
  const reached = gate();
  const release = gate();
  // A second Job's start: built, numbered, then held before its write.
  vi.spyOn(s.context.hub, "sendInput").mockImplementationOnce(async (...args) => (reached.open(), await release.opened, write(...args)));
  const mark = s.machine.seen.length;
  const { runId } = await call(router.jobs.start, { triggerId: s.triggerId }, { context: s.context });
  await reached.opened;
  const [step] = await s.context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
  expect(step).toMatchObject({ startInput: 1, startDeliveredAt: null });
  await runOnly(s, ["read"]);
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  release.open();
  await waitFor(async () => expect((await s.context.db.select().from(stepRuns).where(eq(stepRuns.id, step!.id)))[0]!.startDeliveredAt).not.toBeNull());
  await s.context.engine.idle();
  const starts = s.machine.seen.slice(mark).filter((m): m is Extract<Numbered, { type: "session.start" }> => m.type === "session.start");
  expect(starts).toEqual([expect.objectContaining({ n: 1, start: expect.objectContaining({ sessionId: step!.sessionId }) })]);
  expect(starts[0]!.start.mcpServers).toEqual([expect.objectContaining({ name: s.server, unasked: ["read"] })]);
  // What the runner's session has is that build's.
  expect(await stored(s, step!.sessionId!)).toEqual([{ name: s.server, unasked: ["read"] }]);
});

test.each([
  ["the agent's settings revoke read", (s: Awaited<ReturnType<typeof startedJob>>) => runOnly(s, [])],
  [
    "another process stores read revoked",
    (s: Awaited<ReturnType<typeof startedJob>>, stepId: string) =>
      s.context.db
        .update(stepRuns)
        .set({ narrowed: [{ name: s.server, unasked: [] }] })
        .where(eq(stepRuns.id, stepId)),
  ],
])("a start retried under its number carries no more than when it is numbered: %s while it is built", async (_, revoke) => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  const write = s.context.hub.sendInput.bind(s.context.hub);
  const reached = gate();
  const release = gate();
  // A second Job's start: built, numbered, then held before its write, which the drop refuses.
  vi.spyOn(s.context.hub, "sendInput").mockImplementationOnce(async (...args) => (reached.open(), await release.opened, write(...args)));
  const { runId } = await call(router.jobs.start, { triggerId: s.triggerId }, { context: s.context });
  await reached.opened;
  const [step] = await s.context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
  await runOnly(s, ["read"]);
  const cli = (s.context.engine as unknown as { adapter: { cli: Record<string, (...args: unknown[]) => Promise<unknown>> } }).adapter.cli;
  const numberStart = cli.numberStart!.bind(cli);
  // Once its retry is built: read is revoked.
  vi.spyOn(cli, "numberStart").mockImplementationOnce(async (...args) => (await revoke(s, step!.id), numberStart(...args)));
  const seenBeforeReconnect = s.machine.seen.length;
  const takenBeforeReconnect = s.machine.took.length;
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  release.open();
  const isRetriedStart = (m: Numbered) => m.type === "session.start" && m.start.sessionId === step!.sessionId && m.n === 1;
  await waitFor(async () => {
    expect(s.machine.seen.slice(seenBeforeReconnect).some(isRetriedStart), "runner saw the retried start").toBe(true);
    expect(s.machine.took.slice(takenBeforeReconnect).some(isRetriedStart), "runner accepted the retried start").toBe(true);
    const [row] = await s.context.db.select({ at: stepRuns.startDeliveredAt }).from(stepRuns).where(eq(stepRuns.id, step!.id));
    expect(row?.at, "engine recorded the receipt for the retried start").toBeInstanceOf(Date);
  });
  await s.context.engine.idle();
  const starts = s.machine.seen.slice(seenBeforeReconnect).filter((m): m is Extract<Numbered, { type: "session.start" }> => m.type === "session.start");
  expect(starts).toEqual([expect.objectContaining({ n: 1, start: expect.objectContaining({ sessionId: step!.sessionId }) })]);
  expect(starts[0]!.start.mcpServers).toEqual([expect.objectContaining({ name: s.server, unasked: [] })]);
  expect(await stored(s, step!.sessionId!)).toEqual([{ name: s.server, unasked: [] }]);
});

test("a session lost and resumed under a new number has what its start carries again: an action re-enabled before stays unasked", async () => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  for (const enabled of [false, true]) await call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "send", enabled }, { context: s.context });
  expect(await stored(s)).toEqual([{ name: s.server, unasked: ["read"], denied: ["send"] }]);
  // The runner restarted: it holds nothing, and the session resumes under a new number.
  await s.reconnect([]);
  await waitFor(() => expect(s.machine.took.filter((m) => m.type === "session.start")).toHaveLength(2));
  await waitFor(async () => expect(await stored(s)).toEqual([{ name: s.server, unasked: ["read", "send"] }]));
  const mark = s.machine.permissions.length;
  await s.context.engine.narrowSessions(s.agentId);
  await waitFor(() =>
    expect(s.machine.permissions.slice(mark)).toEqual([
      { type: "session.permissions", sessionId: s.sessionId, servers: [{ name: s.server, unasked: ["read", "send"] }] },
    ]),
  );
});

test("a revocation committed while a new session's start was built comes off that start before it goes, and what an old session was denied stays off it", async () => {
  const s = await startedJob({ tool: { run: ["read"], ask: ["send"] } });
  // The agent lets send run unasked now, straight in its row: the live session never had it, its resume will.
  await runOnly(s, ["read", "send"]);
  const cli = (s.context.engine as unknown as { adapter: { cli: Record<string, (...args: unknown[]) => Promise<unknown>> } }).adapter.cli;
  const numberStart = cli.numberStart!.bind(cli);
  // Once the resume's start is built: read is revoked, and another process stores its narrowing of the lost session.
  vi.spyOn(cli, "numberStart").mockImplementationOnce(async (...args) => {
    await runOnly(s, ["send"]);
    await s.context.db
      .update(stepRuns)
      .set({ narrowed: [{ name: s.server, unasked: [] }] })
      .where(eq(stepRuns.sessionId, s.sessionId));
    return numberStart(...args);
  });
  const mark = s.machine.permissions.length;
  await s.reconnect([]);
  await waitFor(() => expect(s.machine.took.filter((m) => m.type === "session.start")).toHaveLength(2));
  const resumed = s.machine.took.at(-1) as Extract<Numbered, { type: "session.start" }>;
  // Read was revoked while it was built: the start goes without it; send, regained by this new session, stays.
  expect(resumed.start.mcpServers).toEqual([expect.objectContaining({ name: s.server, unasked: ["send"] })]);
  await s.context.engine.idle();
  expect(s.machine.permissions.slice(mark)).toEqual([]);
  expect(await stored(s)).toEqual([{ name: s.server, unasked: ["send"] }]);
});

test("an action disabled again while a resume's start is built stays off it, though what the lost session was denied doesn't change", async () => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  for (const enabled of [false, true]) await call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "send", enabled }, { context: s.context });
  const denied = [{ name: s.server, unasked: ["read"], denied: ["send"] }];
  expect(await stored(s)).toEqual(denied);
  const cli = (s.context.engine as unknown as { adapter: { cli: Record<string, (...args: unknown[]) => Promise<unknown>> } }).adapter.cli;
  const numberStart = cli.numberStart!.bind(cli);
  // Once the resume's start is built with send enabled: send is disabled again. What is stored already denies it.
  vi.spyOn(cli, "numberStart").mockImplementationOnce(async (...args) => {
    await s.context.db
      .update(tools)
      .set({ disabled: ["send"] })
      .where(eq(tools.id, "tool_mail"));
    return numberStart(...args);
  });
  await s.reconnect([]);
  await waitFor(() => expect(s.machine.took.filter((m) => m.type === "session.start")).toHaveLength(2));
  const resumed = s.machine.took.at(-1) as Extract<Numbered, { type: "session.start" }>;
  expect(resumed.start.mcpServers).toEqual([expect.objectContaining({ name: s.server, unasked: ["read"], denied: ["send"] })]);
  expect(await stored(s)).toEqual(denied);
});

test("a session gone while a change's narrowing waits narrows nothing, and the others are narrowed", async () => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  const other = await secondJob(s);
  const engine = s.context.engine as unknown as Record<string, (...args: unknown[]) => Promise<void>>;
  const narrow = engine.narrow!.bind(s.context.engine);
  let first!: { sessionId: string; narrowed: Promise<void> };
  // The first session it narrows has another in its step's place by then, as a skill's invocation gives it.
  vi.spyOn(engine, "narrow").mockImplementationOnce(async (step, ...rest) => {
    const { id, sessionId } = step as { id: string; sessionId: string };
    await s.context.db
      .update(stepRuns)
      .set({ sessionId: `${sessionId}_next` })
      .where(eq(stepRuns.id, id));
    first = { sessionId, narrowed: narrow(step, ...rest) };
    return first.narrowed;
  });
  await call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "send", enabled: false }, { context: s.context });
  await expect(first.narrowed).resolves.toBeUndefined();
  const left = first.sessionId === s.sessionId ? other : s.sessionId;
  const narrowed = [{ name: s.server, unasked: ["read"], denied: ["send"] }];
  await waitFor(() => expect(s.machine.permissions).toEqual([{ type: "session.permissions", sessionId: left, servers: narrowed }]));
  expect(await stored(s, left)).toEqual(narrowed);
});

test("one session's narrowing failing leaves the others narrowed", async () => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  const other = await secondJob(s);
  const engine = s.context.engine as unknown as Record<string, (...args: unknown[]) => Promise<void>>;
  let failed!: string;
  vi.spyOn(engine, "narrow").mockImplementationOnce(async (step) => {
    failed = (step as { sessionId: string }).sessionId;
    throw new Error("connection lost");
  });
  await call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "send", enabled: false }, { context: s.context });
  const left = failed === s.sessionId ? other : s.sessionId;
  await waitFor(() =>
    expect(s.machine.permissions).toEqual([
      { type: "session.permissions", sessionId: left, servers: [{ name: s.server, unasked: ["read"], denied: ["send"] }] },
    ]),
  );
});

test("a refused narrowing only stores the session's permissions, and the holder's next delivery sends them", async () => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  // Another process holds the session's place: this one is refused the narrowing, and admitted the rest.
  Object.assign(s.context.engine, { gate: { admits: (work: PlaceWork) => work !== "narrow" } });
  const sent = vi.spyOn(s.context.hub, "send");
  await call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "send", enabled: false }, { context: s.context });
  const narrowed = [{ name: s.server, unasked: ["read"], denied: ["send"] }];
  expect(sent).not.toHaveBeenCalled();
  expect(await stored(s)).toEqual(narrowed);
  await s.context.engine.deliver(s.stepId);
  await waitFor(() => expect(s.machine.permissions).toEqual([{ type: "session.permissions", sessionId: s.sessionId, servers: narrowed }]));
});

test("a step of an ended run whose turn goes on is narrowed as every live session", async () => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  await s.context.db.update(runs).set({ status: "failed" }).where(eq(runs.id, s.runId));
  await call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "send", enabled: false }, { context: s.context });
  await waitFor(() =>
    expect(s.machine.permissions).toEqual([
      { type: "session.permissions", sessionId: s.sessionId, servers: [{ name: s.server, unasked: ["read"], denied: ["send"] }] },
    ]),
  );
});

test("an action disabled, then enabled again, while the runner is away stays denied to the live session", async () => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  s.runner().ws.terminate();
  await waitFor(() => expect(s.context.hub.isOnline(s.runnerId)).toBe(false));
  for (const enabled of [false, true]) await call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "send", enabled }, { context: s.context });
  const mark = s.machine.permissions.length;
  await s.reconnect([{ id: s.sessionId, received: 1 }]);
  await waitFor(() =>
    expect(s.machine.permissions.slice(mark)).toEqual([
      { type: "session.permissions", sessionId: s.sessionId, servers: [{ name: s.server, unasked: ["read"], denied: ["send"] }] },
    ]),
  );
});

test("an action disabled, then enabled again, while the session's turn is held goes out disabled, and the enable's own narrowing gives nothing back", async () => {
  const s = await startedJob({ tool: { run: ["read", "send"] } });
  // Each session's write turn is the engine's delivery's (`Delivery.inTurn`).
  const delivery = (s.context.engine as unknown as { delivery: Record<string, (...args: unknown[]) => Promise<unknown>> }).delivery;
  const inTurn = delivery.inTurn!.bind(delivery);
  const held = gate();
  void inTurn(s.sessionId, () => held.opened);
  const [disabled, enabled] = [gate(), gate()];
  vi.spyOn(delivery, "inTurn")
    .mockImplementationOnce((...args) => (disabled.open(), inTurn(...args)))
    .mockImplementationOnce((...args) => (enabled.open(), inTurn(...args)));
  const disabling = call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "send", enabled: false }, { context: s.context });
  await disabled.opened;
  const enabling = call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "send", enabled: true }, { context: s.context });
  await enabled.opened;
  held.open();
  await Promise.all([disabling, enabling]);
  const update = { type: "session.permissions", sessionId: s.sessionId, servers: [{ name: s.server, unasked: ["read"], denied: ["send"] }] };
  await waitFor(() => expect(s.machine.permissions).toEqual([update, update]));
});

test("enabling another action of the tool revokes an allow remembered for the run, without strict permissions", async () => {
  const s = await startedJob({ tool: { run: ["read"], ask: ["send", "draft"] } });
  const enabled = (on: boolean) => call(router.tools.setActionEnabled, { toolId: "tool_mail", action: "draft", enabled: on }, { context: s.context });
  const narrowed = [{ name: s.server, unasked: ["read"], denied: ["draft"] }];
  const update = { type: "session.permissions", sessionId: s.sessionId, servers: narrowed };
  await enabled(false);
  // Its update reaches the runner after the procedure returns: landed before the mark below, it isn't counted after it.
  await waitFor(() => expect(s.machine.permissions).toEqual([update]));
  s.runner().emit(s.sessionId, {
    type: "question",
    questionId: "q-send",
    payload: { kind: "permission", toolName: `mcp__${s.server}__send`, input: {}, canAlwaysAllow: false },
  });
  const q = await pendingQuestion(s.context.engine, s.runId);
  await s.context.engine.answer(q.id, { kind: "permission", decision: "allow", remember: "run" }, { type: "user", userId: s.context.ownerId });
  await waitFor(async () => expect(await stored(s)).toEqual([{ name: s.server, unasked: ["read", "send"], denied: ["draft"] }]));
  // The allow holds for the tool's revision it was remembered under: enabling draft makes a new one, and send asks again.
  const mark = s.machine.permissions.length;
  await enabled(true);
  await waitFor(() => expect(s.machine.permissions.slice(mark)).toEqual([update]));
  expect(await stored(s)).toEqual(narrowed);
});

test("an action the owner allowed and remembered stays unasked in the session that asked, across a reconnect", async () => {
  const s = await startedJob({ tool: { run: ["read"], ask: ["send"] } });
  s.runner().emit(s.sessionId, {
    type: "question",
    questionId: "q-send",
    payload: { kind: "permission", toolName: `mcp__${s.server}__send`, input: {}, canAlwaysAllow: false },
  });
  const q = await pendingQuestion(s.context.engine, s.runId);
  await s.context.engine.answer(q.id, { kind: "permission", decision: "allow", remember: "run" }, { type: "user", userId: s.context.ownerId });
  await waitFor(() => expect(s.machine.took.map((m) => m.type)).toEqual(["session.start", "session.answer"]));
  // The runner lets it run unasked from its answer on; the catch-up's update, narrowed, still does.
  await s.reconnect([{ id: s.sessionId, received: 2 }]);
  await waitFor(() =>
    expect(s.machine.permissions).toEqual([{ type: "session.permissions", sessionId: s.sessionId, servers: [{ name: s.server, unasked: ["read", "send"] }] }]),
  );
});
