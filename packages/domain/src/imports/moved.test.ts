// @module-tag long-running
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseServerMessage } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import type { History, Setup } from "../archive/test-fixture.ts";
import * as db from "../db/schema.ts";
import { WAIT_MOVED_TEXT, wokenFromWait } from "../engine/waits.ts";
import { callPlatformTool } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { findRunnerByToken } from "../runners/pairing.ts";
import { launchedStep, personContext, setHeld, signedInAs } from "../runners/test-support.ts";
import { ScriptedRunner, startedJob, waitFor } from "../runners/test-support-runner.ts";
import { upgradeRunner } from "../runners/upgrade.ts";
import type { DataStep, WorkflowDef } from "../workflows/model.ts";
import { fixture, load, marked, naming, type Owner, PRIVATE, setUp, withOthers } from "./test-support.ts";
import { exported } from "./test-support-compare.ts";

// A workspace moved to another install goes on there: the triggers people start, its runners and its conversations.

/** `at`'s install on a socket of this machine, as a runner reaches it: its connection, and the channel it asks for updates on. */
async function serving(at: Pick<Owner, "db" | "hub">) {
  const server = createServer(async (req, res) => {
    const runner = req.url === "/runner/update" && (await findRunnerByToken(at.db, (req.headers.authorization ?? "").slice("Bearer ".length)));
    // As the route: it knows the runner, and this machine names no build.
    res.writeHead(runner ? 400 : 401).end();
  });
  server.on("upgrade", (req, socket, head) => upgradeRunner(req, socket, head, async () => at.hub));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const machine = () =>
  ({
    seq: 100,
    seen: [],
    took: [],
    frames: [],
    permissions: [],
    lastSeq: 0,
  }) as ConstructorParameters<typeof ScriptedRunner>[2];
const connect = (server: string, token: string, of = machine()) => ({
  of,
  runner: new ScriptedRunner(`${server.replace("http", "ws")}/runner/ws`, token, of, []),
});

/** Bob's: a schedule that is on, a chat and a button others start, and his private chat, which the chat's trigger started. */
function his(given: Setup & History) {
  marked(given);
  for (const t of given.triggers) if (["tr1", "tr2"].includes(t.id)) t.ownerId = "p2";
  const [chat] = given.triggers;
  chat!.config = { kind: "manual", placement: "chat" };
  given.triggers.push({
    ...structuredClone(chat!),
    id: "tr8",
    name: "tr8",
    config: { kind: "manual", placement: "button" },
    plugin: null,
  });
  // His own subscription on the runner, which each of them may run on.
  for (const e of given.enrollments) if (e.harness === "codex") e.personId = "p2";
  const [agent] = given.agents;
  Object.assign(agent!, { harnessId: "h2", model: null, effort: null, modelRule: null });
}

test("until its person accepts, a schedule stays off and says why, while a chat and a button others start run on the starter's own subscription or not at all", async () => {
  const at = await withOthers();
  await at.db.insert(db.user).values({ id: "bob", name: "Bob", email: "bob@example.com", emailVerified: true });
  const bob = await signedInAs(at, "bob");
  const done = await load(at, await fixture(his));
  const invited = done.people.listed.find((p) => p.email === "bob@example.com");
  const named = async (name: string) => (await at.db.select().from(db.triggers).where(eq(db.triggers.name, name)))[0]!;
  const [schedule, chat, button] = [await named("tr2"), await named("tr1"), await named("tr8")];
  const shown = (id: string) => call(router.triggers.get, { id }, { context: at });

  expect(await shown(schedule.id)).toMatchObject({ enabled: false, waitsFor: "Bob Example" });
  for (const { id } of [chat, button]) {
    expect(await shown(id)).toMatchObject({ enabled: true });
    expect(await shown(id)).not.toHaveProperty("waitsFor");
  }

  // Mia has a subscription of her own there; Kim has none, and the runner has no key of the workspace's.
  const [runner] = await at.db.select().from(db.runners);
  await at.db.update(db.runners).set({ clis: { codex: { version: "0.169.0", signedIn: true } } });
  const pinned = (person: Awaited<ReturnType<typeof personContext>>) => ({
    ...person,
    headers: naming(person.headers, at),
  });
  const mia = pinned(await personContext(at, "mia", "member"));
  const kim = pinned(await personContext(at, "kim", "member"));
  expect(await at.db.select().from(db.subscriptionEnrollments).where(eq(db.subscriptionEnrollments.harness, "codex"))).toEqual([]);
  await at.db.insert(db.subscriptionEnrollments).values({
    id: "enr_mia",
    workspaceId: at.workspaceId,
    runnerId: runner!.id,
    userId: "mia",
    harness: "codex",
    identity: `sha256:${"a".repeat(64)}`,
  });
  for (const { id } of [chat, button]) {
    const { runId } = await call(router.jobs.start, { triggerId: id }, { context: mia });
    const [run] = await at.db.select().from(db.runs).where(eq(db.runs.id, runId));
    expect(run).toMatchObject({ ownerId: "mia", triggerId: id });
    // What it used: hers, by its own step and by every grant there is.
    expect((await launchedStep(at.db, runId)).placement).toEqual({
      kind: "personal",
      enrollmentId: "enr_mia",
      actorId: "mia",
    });
    const refused = await call(router.jobs.start, { triggerId: id }, { context: kim });
    await waitFor(async () => {
      const [step] = await at.db
        .select()
        .from(db.stepRuns)
        .where(and(eq(db.stepRuns.runId, refused.runId), eq(db.stepRuns.status, "failed")));
      expect(step?.error).toContain("engine.fail.personalOnly");
    });
  }
  // Nor is there anywhere else a credential was given to a run on another person's.
  expect((await at.db.select().from(db.personalGrants)).filter((g) => ![at.ownerId, "mia"].includes(g.actorId))).toEqual([]);

  // His private chat is nobody's to see or to go on with, though its trigger works.
  const held = (await at.db.select().from(db.heldRecords)).filter((h) => h.kind === "jobs").map((h) => h.recordId!);
  expect(held.length).toBeGreaterThan(0);
  for (const context of [{ ...at, headers: naming(at.headers, at) }, mia])
    for (const runId of held) await expect(call(router.runs.sendChat, { runId, text: "Hello?" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(JSON.stringify(await at.db.select().from(db.messages))).not.toContain(PRIVATE);

  if (invited?.is !== "invited") throw new Error("Bob isn't invited");
  await call(router.workspace.acceptInvitation, { token: invited.link.split("#")[1]! }, { context: bob });
  expect(await named("tr2")).toMatchObject({
    enabled: true,
    ownerId: "bob",
    nextFireAt: schedule.nextFireAt,
  });
  for (const name of ["tr1", "tr8"]) expect(await named(name)).toMatchObject({ enabled: true, ownerId: "bob" });
  expect((await at.db.select().from(db.runs).where(inArray(db.runs.id, held))).map((r) => r.ownerId)).toEqual(held.map(() => "bob"));
});

test("at a new address, the command given brings the same runner back: one of that name, online, with its harnesses, where their agents' Jobs start", async () => {
  const at = await withOthers();
  const token = "token-its-machine-has-kept";
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const done = await load(
    at,
    await fixture((given) => {
      for (const s of given.secrets) if (s.field === "runnerTokenHash") s.value = tokenHash;
      // The fixture's session there has no start of its own, which any real one has: it is over.
      for (const s of given.steps) if (s.runsOn === "rn1") s.status = "succeeded";
      Object.assign(given.agents[0]!, {
        harnessId: "h1",
        model: null,
        effort: null,
        modelRule: null,
      });
    }),
  );
  const [listed] = done.runners.listed;
  const [before] = await at.db.select().from(db.runners);
  expect(listed).toMatchObject({ id: before!.id, name: "Office machine", reconnects: false });
  const { command } = listed!;
  expect(command).toBe("docker exec -it dispand-runner dispand-runner move --server https://dispand.test");

  // The machine, as the old install left it: only its command line runs here.
  const server = await serving(at);
  const base = await mkdtemp(join("/var/tmp", "moved-"));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, "config");
  await mkdir(dir);
  const was = {
    server: "https://old.example.com",
    roots: [join(base, "work")],
    allowBypass: false,
    runnerId: "runner_old",
  };
  const run = (args: string[]) =>
    promisify(execFile)(process.execPath, [new URL("../../../../apps/runner/src/main.ts", import.meta.url).pathname, ...args, "--config", dir], {
      env: { PATH: process.env.PATH, HOME: join(base, "home") },
    });
  const args = command!.split("dispand-runner dispand-runner ")[1]!.replace("https://dispand.test", server).split(" ");
  // Another machine's token, or what the file has of this one's: neither is that runner.
  for (const other of ["another-token", tokenHash]) {
    await writeFile(join(dir, "config.json"), JSON.stringify({ ...was, token: other }));
    await expect(run(args)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("doesn't know this runner"),
    });
    expect(JSON.parse(await readFile(join(dir, "config.json"), "utf8"))).toEqual({
      ...was,
      token: other,
    });
    await connect(server, other).runner.closed;
  }
  await writeFile(join(dir, "config.json"), JSON.stringify({ ...was, token }));
  await run(args);
  const config = JSON.parse(await readFile(join(dir, "config.json"), "utf8")) as {
    server: string;
    token: string;
  };
  expect(config).toEqual({ ...was, server, token });

  const { of } = connect(config.server, config.token);
  await waitFor(() => expect(at.hub.isOnline(before!.id)).toBe(true));
  const listedNow = await call(router.runners.list, undefined, {
    context: { ...at, headers: naming(at.headers, at) },
  });
  expect(listedNow.map(({ id, name, status }) => ({ id, name, status }))).toEqual([{ id: before!.id, name: "Office machine", status: "online" }]);
  const harnesses = await at.db.select().from(db.harnesses).where(eq(db.harnesses.runnerId, before!.id));
  expect(harnesses.map((h) => h.name).toSorted()).toEqual(["Claude Code", "Codex"]);
  const [button] = await at.db.select().from(db.triggers).where(eq(db.triggers.name, "tr1"));
  await call(router.jobs.start, { triggerId: button!.id }, { context: { ...at, headers: naming(at.headers, at) } });
  await waitFor(() => expect(of.took.map((m) => m.type)).toContain("session.start"));
});

test("a moved conversation is its person's to go on with: their message starts its next session, and the reply arrives", async () => {
  const s = await startedJob({ chat: true });
  s.runner().emit(s.sessionId, { type: "turn-start", turnId: "t1", interruptible: true });
  s.runner().emit(s.sessionId, { type: "text", delta: "Hello." });
  s.runner().emit(s.sessionId, { type: "turn-end", turnId: "t1" });
  await waitFor(async () => expect(await s.row()).toMatchObject({ turnStatus: "idle" }));
  // As getting ready to move leaves it, its runner having lost the session's turn before.
  await s.context.db
    .update(db.stepRuns)
    .set({ resumeAfterSession: { sessionId: s.sessionId, ended: true }, turnStatus: "unknown", idleSince: null })
    .where(eq(db.stepRuns.id, s.stepId));
  const [{ tokenHash } = { tokenHash: null }] = await s.context.db.select().from(db.runners);
  const file = await exported(s.context as unknown as Owner);

  const at = await setUp();
  await load(at, file);
  const [run] = await at.db.select().from(db.runs);
  const [trigger] = await at.db.select().from(db.triggers).where(eq(db.triggers.id, run!.triggerId!));
  expect(trigger!.id).not.toBe(s.triggerId);
  const listed = async () => (await call(router.runs.conversations, { runId: run!.id }, { context: at }))[0];
  expect(await listed()).toMatchObject({ canContinue: true });
  // Its session is over and it owes nothing: quiet, it completes as any chat does, and is still theirs to go on with.
  const quiet = async () => {
    const [{ idleSince } = { idleSince: null }] = await at.db.select().from(db.stepRuns);
    expect(idleSince).not.toBeNull();
    await at.db.update(db.stepRuns).set({ idleSince: new Date(idleSince!.getTime() - 31 * 60_000) });
    await at.engine.settleIdleChats();
    return (await at.db.select().from(db.runs))[0]!.status;
  };
  expect(await quiet()).toBe("succeeded");
  expect(await listed()).toMatchObject({ canContinue: true });
  // Nothing of it names the trigger by the id it had.
  expect(JSON.stringify([run, await at.db.select().from(db.stepRuns)])).not.toContain(s.triggerId);

  const server = await serving(at);
  const token = "token-its-machine-has-kept";
  expect(tokenHash).not.toBeNull();
  await at.db.update(db.runners).set({ tokenHash: createHash("sha256").update(token).digest("hex") });
  const { of, runner } = connect(server, token);
  // Told to stop a session it doesn't have, a runner says that it ended.
  runner.ws.on("message", (data) => {
    const msg = parseServerMessage((data as Buffer).toString());
    if (msg.type === "session.stop") runner.emit(msg.sessionId, { type: "session-ended" });
  });
  runner.onTaken = (msg) => {
    if (msg.type !== "session.start") return;
    runner.emit(msg.start.sessionId, { type: "turn-start", turnId: "t2", interruptible: true });
    runner.emit(msg.start.sessionId, { type: "text", delta: "Still here.", newMessage: true });
    runner.emit(msg.start.sessionId, { type: "turn-end", turnId: "t2" });
  };
  await waitFor(async () => expect((await call(router.runners.list, undefined, { context: at }))[0]!.status).toBe("online"));
  await call(router.runs.sendChat, { runId: run!.id, text: "Are you there?" }, { context: at });
  await waitFor(() => expect(of.took.map((m) => m.type)).toEqual(["session.start"]));
  await waitFor(async () => {
    const said = (await call(router.runs.get, { runId: run!.id }, { context: at })).messages.map((m) => m.text);
    expect(said.at(-1)).toBe("Still here.");
  });
  expect(await listed()).toMatchObject({ canContinue: true });
});

test("a Job that waited arrives with its wait ended: its agent is told it can't be met here, and goes on in a new session if its transcript stayed behind", async () => {
  const s = await startedJob();
  await waitFor(async () => expect((await s.row()).cliSessionId).toBe("cli-1"));
  const identity = { runId: s.runId, ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, agentId: s.agentId };
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  expect(await callPlatformTool(s.context, identity, "jobs_wait", { until })).toMatchObject({ ok: true });
  const file = await exported(s.context as unknown as Owner);

  const at = await setUp();
  await load(at, file);
  // Its trigger's node has a step too: the one that waited is its wait's.
  const [made] = await at.db.select().from(db.waits);
  expect(made).toMatchObject({ kind: "time", state: "unmet" });
  const [step] = await at.db.select().from(db.stepRuns).where(eq(db.stepRuns.id, made!.stepRunId));
  expect(step).toMatchObject({ status: "running", working: false, queueClass: "resume", pendingAction: { kind: "resume", over: true } });
  expect(step!.queuedAt).not.toBeNull();
  expect(await wokenFromWait(at.db, step!.id)).toBe(true);
  expect((await at.db.select().from(db.runs))[0]!.status).toBe("running");
  const told = await at.db.select().from(db.messages).where(eq(db.messages.stepRunId, step!.id)).orderBy(db.messages.position);
  expect(told.at(-1)).toMatchObject({ role: "user", text: WAIT_MOVED_TEXT, result: { kind: "event", event: "wait-over" } });
  const ended = await at.db.select({ action: db.audit.action }).from(db.audit).where(eq(db.audit.jobId, step!.runId));
  expect(ended.map((a) => a.action)).toContain("job.waitUnmet");

  // Its runner comes back without the transcript: the resume fails, and a new session starts, told the conversation.
  const token = "token-its-machine-has-kept";
  await at.db.update(db.runners).set({ tokenHash: createHash("sha256").update(token).digest("hex") });
  const { of, runner } = connect(await serving(at), token);
  runner.onTaken = (msg) => {
    if (msg.type === "session.start" && msg.start.resumeCliSessionId)
      runner.emit(msg.start.sessionId, { type: "error", kind: "cannot-resume", message: "no transcript" });
  };
  await waitFor(() => expect(at.hub.isOnline(step!.runnerId!)).toBe(true));
  await at.engine.redrainReleased(new Date());
  const starts = () => of.took.flatMap((m) => (m.type === "session.start" ? [m.start] : []));
  await waitFor(() => expect(starts().length).toBe(2));
  const [resumed, fresh] = starts();
  expect(resumed!.resumeCliSessionId).toBe("cli-1");
  expect(fresh!.resumeCliSessionId).toBeUndefined();
  expect(fresh!.prompt).toContain(WAIT_MOVED_TEXT);
});

test("a workflow run whose wait step waited arrives with its wait ended: the step takes Else, and the run goes on there, waiting still on its time wait", async () => {
  const from = await setUp();
  const context = from;
  const orders = await call(router.tables.create, { name: "Orders" }, { context });
  await call(router.tables.setPrimitive, { id: orders.id, primitive: true }, { context });
  const order = await call(router.rows.create, { tableId: orders.id, values: { [orders.fields[0]!.id]: "A-1" } }, { context });
  const log = await call(router.tables.create, { name: "Log" }, { context });
  const logged = (id: string, text: string): DataStep => ({
    id,
    key: id,
    type: "data",
    name: id,
    action: "create-row",
    tableId: log.id,
    inputs: [{ fieldId: log.fields[0]!.id, source: { type: "value", value: text } }],
  });
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context });
  const def: WorkflowDef = {
    trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Start" } },
    steps: [
      {
        ...{ id: "n_wait", key: "shipped", type: "wait", name: "Shipped", waitFor: "row", tableId: orders.id, deadlineHours: 24 },
        ...{ rowId: { type: "value", value: order.id }, filters: [{ fieldId: orders.fields[0]!.id, op: "is", value: { type: "value", value: "B-2" } }] },
      },
      logged("n_then", "then"),
      logged("n_else", "else"),
      {
        id: "n_later",
        key: "later",
        type: "wait",
        name: "Later",
        waitFor: "time",
        at: { type: "value", value: new Date(Date.now() + 3_600_000).toISOString() },
      },
    ],
    edges: [
      { from: "n_start", to: "n_wait" },
      { from: "n_start", to: "n_later" },
      { from: "n_wait", to: "n_then", branch: "then" },
      { from: "n_wait", to: "n_else", branch: "else" },
    ],
  };
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def }, { context });
  const runId = await from.engine.startRun(workflow.id);
  await from.engine.idle();
  expect((await from.db.select().from(db.waits).where(eq(db.waits.runId, runId)))[0]).toMatchObject({ state: "waiting" });
  const file = await exported(from);

  const at = await setUp();
  await load(at, file);
  const [made] = await at.db.select().from(db.waits).where(eq(db.waits.kind, "row"));
  expect(made).toMatchObject({ kind: "row", state: "unmet" });
  expect((await at.db.select().from(db.runs).where(eq(db.runs.id, made!.runId)))[0]!.status).toBe("waiting");
  const [step] = await at.db.select().from(db.stepRuns).where(eq(db.stepRuns.id, made!.stepRunId));
  expect(step).toMatchObject({ status: "succeeded", pendingAction: null, outputs: { matched: "false", outcome: "unmet", row_id: "", values: "" } });
  // No agent to tell.
  expect(await at.db.select().from(db.messages).where(eq(db.messages.stepRunId, step!.id))).toEqual([]);
  const ended = await at.db.select({ action: db.audit.action }).from(db.audit).where(eq(db.audit.jobId, step!.runId));
  expect(ended.map((a) => a.action)).toContain("job.waitUnmet");
  await at.engine.redrainReleased(new Date());
  await at.engine.idle();
  const steps = await at.db.select().from(db.stepRuns).where(eq(db.stepRuns.runId, step!.runId));
  expect(Object.fromEntries(steps.map((s) => [s.nodeId, s.status]))).toMatchObject({
    n_wait: "succeeded",
    n_then: "skipped",
    n_else: "succeeded",
    n_later: "waiting",
  });
  expect((await at.db.select().from(db.runs).where(eq(db.runs.id, step!.runId)))[0]!.status).toBe("waiting");
});

test("a workflow run waiting for a time keeps its time: passed while the workspace is held, it takes Then once released, once", async () => {
  const from = await setUp();
  const context = from;
  const log = await call(router.tables.create, { name: "Log" }, { context });
  const workflow = await call(router.workflows.create, { name: "Later" }, { context });
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  const def: WorkflowDef = {
    trigger: { type: "manual", field: { id: "n_start", key: "start", type: "button", label: "Start" } },
    steps: [
      { id: "n_wait", key: "later", type: "wait", name: "Later", waitFor: "time", at: { type: "value", value: until } },
      {
        ...{ id: "n_then", key: "then", type: "data", name: "then", action: "create-row", tableId: log.id },
        inputs: [{ fieldId: log.fields[0]!.id, source: { type: "value", value: "then" } }],
      },
    ],
    edges: [
      { from: "n_start", to: "n_wait" },
      { from: "n_wait", to: "n_then", branch: "then" },
    ],
  };
  await call(router.workflows.update, { id: workflow.id, name: "Later", def }, { context });
  await from.engine.startRun(workflow.id);
  await from.engine.idle();
  const file = await exported(from);

  const at = await setUp();
  await load(at, file);
  const [made] = await at.db.select().from(db.waits);
  expect(made).toMatchObject({ kind: "time", state: "waiting", dueAt: new Date(until) });
  const state = async () => {
    const steps = await at.db.select().from(db.stepRuns).where(eq(db.stepRuns.runId, made!.runId));
    const rows = await at.db.select().from(db.rows);
    const actions = await at.db.select({ action: db.audit.action }).from(db.audit).where(eq(db.audit.jobId, made!.runId));
    return {
      steps: Object.fromEntries(steps.map((s) => [s.nodeId, s.status])),
      rows: rows.length,
      met: actions.filter((a) => a.action === "job.waitMet").length,
    };
  };
  expect(await state()).toEqual({ steps: { n_start: "succeeded", n_wait: "waiting", n_then: "pending" }, rows: 0, met: 0 });
  // Its time passes while the workspace is held: nothing moves.
  await setHeld(at, true);
  const later = new Date(Date.now() + 2 * 60 * 60_000);
  await at.engine.settleWaits(later);
  await at.engine.idle();
  expect(await state()).toEqual({ steps: { n_start: "succeeded", n_wait: "waiting", n_then: "pending" }, rows: 0, met: 0 });
  await setHeld(at, false);
  await at.engine.redrainReleased(later);
  await at.engine.settleWaits(later);
  await at.engine.idle();
  const once = await state();
  expect(once).toEqual({ steps: { n_start: "succeeded", n_wait: "succeeded", n_then: "succeeded" }, rows: 1, met: 1 });
  const [step] = await at.db.select().from(db.stepRuns).where(eq(db.stepRuns.id, made!.stepRunId));
  expect(step!.outputs).toMatchObject({ matched: "true", outcome: "met" });
  await at.engine.settleWaits(later);
  await at.engine.idle();
  expect(await state()).toEqual(once);
});
