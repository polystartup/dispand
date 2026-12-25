import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { asc, eq, inArray, like, type SQL, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { sweepAudit } from "../audit/sweep.ts";
import { type Db, migrateDb, type Tx } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { Engine } from "../engine/engine.ts";
import { MAX_WALK_PAGES, Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { EMAIL_TIMEOUT_MS } from "../notifications/email.ts";
import { router } from "../rpc/router.ts";
import { asCli, harnessIn, jobIdentity, launchedStep, ownerContext, personContext, runnerWithClis, secondWorkspace, setHeld } from "../runners/test-support.ts";
import { newId } from "../ids.ts";
import { decide, releaseReservation, RESERVATION_TTL_MS } from "../spending/reservations.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { InstalledTools } from "../tools/executor.ts";
import { CALL_TIMEOUT_MS, LIST_TIMEOUT_MS } from "../tools/mcp.ts";
import { oauthStore } from "../tools/oauth-store.ts";
import { createOAuthProvider, REFRESH_LIMIT_MS } from "../tools/oauth-provider.ts";
import { POLL_TIMEOUT_MS } from "../tools/poll.ts";
import { MAX_WAITING_DELIVERIES, receiveDelivery, replayDeliveries } from "../triggers/webhooks.ts";
import { atWork as working, NOTES_MS, POLL_OPEN_MS, SENDING_MS, shown } from "./at-work.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "./authorize.ts";
import { shareHolds } from "./hold.ts";
import { OPEN_CALL_MS } from "./open-calls.ts";
import { READYING_MS } from "./readying.ts";

// A hold never stops anything: a workspace gets ready first, and is held only once nothing is at work there, whatever the
// kind of work (`workspace/at-work.ts`). What a held one refuses is in `hold.test.ts` and `hold-write.test.ts`.

const atWork = async (...at: Parameters<typeof working>) => shown(await working(...at));
type Owner = Awaited<ReturnType<typeof ownerContext>>;
/** An owner with an agent whose Jobs start from a button, on a harness of its own, with room for one at a time. */
async function setup() {
  const owner = await ownerContext();
  const adapter = new FakeAdapter();
  const engine = new Engine(owner.db, adapter);
  onTestFinished(() => engine.stop());
  const headers = new Headers({ cookie: owner.headers.get("cookie")!, [ORGANIZATION_HEADER]: owner.organizationId, [WORKSPACE_HEADER]: owner.workspaceId });
  const context = { ...owner, engine, headers } as unknown as Owner;
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "acceptEdits" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  const config = { kind: "manual", placement: "button" };
  const trigger = await call(router.triggers.create, { agentId: agent.id, name: "Go", instructions: "Go.", config } as never, { context });
  const start = async () => {
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
    await engine.idle();
    return runId;
  };
  const tick = async (now = new Date()) => {
    await inScope(SYSTEM, () => new Scheduler(owner.db, engine, { now: () => now }).tick());
    await engine.idle();
  };
  return { context, db: owner.db, adapter, engine, agent, harness, start, tick };
}
const at = (context: Owner) => ({ workspaceId: context.workspaceId });
const hold = (context: Owner) => call(router.organization.holdWorkspace, at(context), { context });
const refusedBy = (atWork: unknown[]) => ({ code: "CONFLICT", data: { key: "workspace.atWork", values: { workspace: "Main workspace" }, atWork } });
const heldAt = async (db: Db) => (await db.select({ at: schema.workspaces.heldAt }).from(schema.workspaces))[0]!.at;

test("a workspace gets ready: no new Job starts, what runs goes on, and it is held once nothing is at work", async () => {
  const s = await setup();
  const { context } = s;
  const running = await s.start();
  expect(s.adapter.starts).toHaveLength(1);
  const job = { kind: "job", runId: running, name: "Clerk" };
  const { until, atWork: listed } = await call(router.organization.readyWorkspace, at(context), { context });
  expect(listed).toEqual([job]);
  expect(until.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);
  // Everyone in it is told why their Jobs wait.
  expect(await call(router.workspace.held, undefined, { context })).toMatchObject({ held: false, readying: true });

  // Made, and waits: whatever goes on with it meanwhile.
  const waiting = await s.start();
  await s.tick();
  await s.engine.continueRun(waiting);
  expect(s.adapter.starts).toHaveLength(1);

  // Refused while one is at work, with what is, and nothing of the hold is kept.
  await expect(hold(context)).rejects.toMatchObject(refusedBy([job]));
  expect(await heldAt(s.db)).toBeNull();

  // Stopped by its owner, whoever's Job it is; the one that waits isn't at work.
  expect(await call(router.organization.stopAtWork, at(context), { context })).toEqual({ stopped: 1 });
  expect(await call(router.organization.workLeft, at(context), { context })).toEqual({ atWork: [], idle: { count: 0, background: [] } });
  expect(await hold(context)).toEqual({ held: true });
  await s.tick();
  expect(s.adapter.starts).toHaveLength(1);

  // Released, the Job that waited starts, once.
  await setHeld(context, false);
  await s.tick();
  await s.tick();
  expect(s.adapter.starts).toHaveLength(2);
  const actions = await s.db
    .select({ action: schema.audit.action })
    .from(schema.audit)
    .where(inArray(schema.audit.action, ["workspace.readying", "workspace.readyingEnded", "workspace.held", "workspace.released"]))
    .orderBy(asc(schema.audit.at), asc(schema.audit.id));
  expect(actions.map((a) => a.action)).toEqual(["workspace.readying", "workspace.held", "workspace.released"]);
});

test("getting ready is cancelled, or ends by itself when nobody comes back to it, and new Jobs start again", async () => {
  const s = await setup();
  const { context } = s;
  const ready = () => call(router.organization.readyWorkspace, at(context), { context });
  await ready();
  await s.start();
  expect(s.adapter.starts).toHaveLength(0);
  await call(router.organization.cancelReadying, at(context), { context });
  await s.tick();
  expect(s.adapter.starts).toHaveLength(1);
  await s.engine.stopRun((await s.db.select({ id: schema.runs.id }).from(schema.runs))[0]!.id);

  await ready();
  await s.start();
  await s.tick(new Date(Date.now() + READYING_MS - 60_000));
  expect(s.adapter.starts).toHaveLength(1);
  await s.tick(new Date(Date.now() + READYING_MS + 60_000));
  expect(s.adapter.starts).toHaveLength(2);
  expect((await s.db.select({ at: schema.workspaces.readyingAt }).from(schema.workspaces))[0]).toEqual({ at: null });
});

test("only the organization's owner gets a workspace ready, sees what is at work there, or stops it", async () => {
  const { context } = await setup();
  const manager = await personContext(context, "user_mo", "manager");
  const { readyWorkspace, workLeft, stopAtWork, cancelReadying } = router.organization;
  for (const procedure of [readyWorkspace, workLeft, stopAtWork, cancelReadying] as unknown as (typeof workLeft)[])
    for (const [who, workspaceId] of [
      [{ ...manager, headers: new Headers({ ...Object.fromEntries(context.headers), cookie: manager.headers.get("cookie")! }) }, context.workspaceId],
      [context, "ws_elsewhere"],
    ] as const)
      await expect(call(procedure, { workspaceId }, { context: who })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a hold waits for a session that asks while another of its tools still runs, and for one that only asks it doesn't", async () => {
  const context = await ownerContext();
  const { runId } = await jobIdentity(context);
  const step = await launchedStep(context.db, runId);
  let seq = 0;
  const says = (event: Parameters<Owner["engine"]["onHarnessEvent"]>[1]) =>
    context.engine.onHarnessEvent(step.sessionId, event, { runnerId: step.runnerId!, seq: ++seq });
  const jobs = async () => (await atWork(context.db, context.workspaceId, new Date())).length;
  await says({ type: "tool", name: "Bash", status: "started" });
  await says({ type: "tool", name: "Mail_send", status: "started" });
  await says({ type: "question", questionId: "rq_1", payload: { kind: "permission", toolName: "Mail_send", input: {}, canAlwaysAllow: false } });
  const [asking] = await context.db.select().from(schema.stepRuns).where(eq(schema.stepRuns.id, step.id));
  expect(asking).toMatchObject({ status: "waiting", toolsRunning: 2 });
  expect(await jobs()).toBe(1);
  await says({ type: "tool", name: "Bash", status: "done" });
  expect(await jobs()).toBe(0);
});

/** A Job's session whose runner is away (this context's never connected): what it asks, and its answers, which don't reach it. */
async function asking(...ids: string[]) {
  const context = await ownerContext();
  const { runId } = await jobIdentity(context);
  const step = await launchedStep(context.db, runId);
  let seq = 0;
  type Said = Parameters<Owner["engine"]["onHarnessEvent"]>[1];
  const says = (event: Said) => context.engine.onHarnessEvent(step.sessionId, event, { runnerId: step.runnerId!, seq: ++seq });
  for (const questionId of ids) {
    await says({ type: "tool", name: "Mail_send", status: "started" });
    await says({ type: "question", questionId, payload: { kind: "permission", toolName: "Mail_send", input: {}, canAlwaysAllow: false } });
  }
  const answer = async (questionId: string) => {
    const [q] = await context.db.select().from(schema.questions).where(eq(schema.questions.runnerQuestionId, questionId));
    await context.engine.answer(q!.id, { kind: "permission", decision: "allow" });
    await context.engine.idle();
  };
  const jobs = async () => (await atWork(context.db, context.workspaceId, new Date())).length;
  return { says, answer, jobs };
}

test("a session one of whose two questions is answered waits for the other: it is no more at work than before", async () => {
  const s = await asking("rq_1", "rq_2");
  expect(await s.jobs()).toBe(0);
  await s.answer("rq_1");
  expect(await s.jobs()).toBe(0);
  await s.answer("rq_2");
  expect(await s.jobs()).toBe(0);
});

test("a Bash that runs beside an Approval is at work, the Approval answered while the runner is away or not", async () => {
  const s = await asking("rq_1");
  await s.says({ type: "tool", name: "Bash", status: "started" });
  expect(await s.jobs()).toBe(1);
  await s.answer("rq_1");
  expect(await s.jobs()).toBe(1);
  await s.says({ type: "tool", name: "Bash", status: "done" });
  expect(await s.jobs()).toBe(0);
});

test("a hold waits for no Job that waits itself: for an answer kept for it, or in a loop whose step doesn't start", async () => {
  const context = await ownerContext();
  const { runId } = await jobIdentity(context);
  await vi.waitFor(async () => expect(await context.db.select().from(schema.stepRuns).where(eq(schema.stepRuns.working, true))).toHaveLength(1));
  const jobs = async () => (await atWork(context.db, context.workspaceId, new Date())).length;
  expect(await jobs()).toBe(1);
  // It has its place, and an answer its session was never sent.
  const [step] = await context.db.select().from(schema.stepRuns).where(eq(schema.stepRuns.working, true));
  const id = newId("q");
  await context.db.insert(schema.questions).values({
    ...{ id, runId, stepRunId: step!.id, sessionId: step!.sessionId, ownerId: context.ownerId, addresseeId: context.ownerId },
    ...{ placement: "notifications", kind: "approval", status: "answered", answeredAt: new Date() },
    payload: { kind: "permission", toolName: "Mail_send", input: {}, canAlwaysAllow: false },
    answer: { kind: "permission", decision: "allow" },
  });
  expect(await jobs()).toBe(0);
  // Numbered, it may be there already, and the session at work.
  await context.db.update(schema.questions).set({ input: 2 }).where(eq(schema.questions.id, id));
  expect(await jobs()).toBe(1);
  await context.db.update(schema.questions).set({ input: null }).where(eq(schema.questions.id, id));

  const [run] = await context.db.select({ def: schema.runs.def }).from(schema.runs).where(eq(schema.runs.id, runId));
  const loop = { id: "n_loop", key: "loop", type: "loop", name: "Each", list: null };
  await context.db
    .update(schema.runs)
    .set({ def: { ...run!.def!, steps: [...run!.def!.steps, loop as never] } })
    .where(eq(schema.runs.id, runId));
  await context.db.insert(schema.stepRuns).values({ id: newId("step"), runId, nodeId: "n_loop", status: "running" });
  expect(await jobs()).toBe(0);
  // A Tool step's call has no session either, and is at work.
  await context.db.insert(schema.stepRuns).values({ id: newId("step"), runId, nodeId: "n_tool", status: "running", startedAt: new Date() });
  expect(await jobs()).toBe(1);
  await context.db.delete(schema.stepRuns).where(sql`${schema.stepRuns.nodeId} in ('n_loop', 'n_tool')`);
  await context.db.update(schema.runs).set({ def: run!.def }).where(eq(schema.runs.id, runId));
});

test("each kind of outside call keeps a hold away while its row is open, and one a dead process left stops counting after longer than it can last", async () => {
  const s = await setup();
  const { context, db } = s;
  const { ownerId, workspaceId } = context;
  const { harnessId } = await harnessIn(db, workspaceId, ownerId);
  const runId = await s.start();
  await s.engine.stopRun(runId);
  await s.engine.idle();
  const [step] = await db
    .select()
    .from(schema.stepRuns)
    .where(sql`${schema.stepRuns.harnessId} is not null`);
  const [trigger] = await db.select().from(schema.triggers);
  await db.insert(schema.tools).values({ id: "tool_mail", workspaceId, ownerId, name: "Mail", kind: "http", url: "https://mail.example.com" } as never);
  await db
    .insert(schema.pushSubscriptions)
    .values({ id: "dev", ownerId, endpoint: "https://push.example.com/1", keys: "k", label: "Chrome", language: "en" } as never);
  await db.insert(schema.notes).values({ id: "no1", runId, addresseeId: ownerId, text: "Done." });
  await db.insert(schema.spending).values({ id: "sp1", workspaceId, scope: "workspace" }).onConflictDoNothing();
  const payload = { kind: "notice", notice: "upgrade", budgetCents: 1, jobLimitCents: null } as never;
  await db.insert(schema.questions).values({ id: "q1", spendingId: "sp1", placement: "notifications", kind: "notice", status: "pending", payload });
  await db.insert(schema.marketplaces).values({ id: "mk1", workspaceId, ownerId, name: "Ours", url: "https://git.example.com/a.git" } as never);
  await db.insert(schema.plugins).values({ id: "pl1", workspaceId, ownerId, marketplaceId: "mk1", name: "kit", description: "", components: {} } as never);
  const sent = (since: Date) => ({ sentAt: since, sending: true });
  /** Each: what it writes as it begins, `since` when, what ends it, how long it counts, and how it is listed. */
  const kinds: Record<string, { open: (since: Date) => Promise<unknown>; close: () => Promise<unknown>; lasts: number; as: object }> = {
    "a tool's call or token refresh": {
      open: (since) => db.update(schema.tools).set({ openCalls: { call_1: since.toISOString() } }),
      close: () => db.update(schema.tools).set({ openCalls: {} }),
      lasts: OPEN_CALL_MS,
      as: { kind: "tool", name: "Mail" },
    },
    "a poll": {
      open: (since) => db.insert(schema.polls).values({ id: "p1", triggerId: trigger!.id, at: since, status: "calling" }),
      close: () => db.update(schema.polls).set({ status: "polled" }),
      lasts: POLL_OPEN_MS,
      as: { kind: "poll", name: "Go" },
    },
    "a workflow's Tool step": {
      open: (since) => db.insert(schema.stepRuns).values({ id: "sr_tool", runId, nodeId: "n_tool", status: "running", startedAt: since }),
      close: () => db.delete(schema.stepRuns).where(eq(schema.stepRuns.id, "sr_tool")),
      lasts: OPEN_CALL_MS,
      as: { kind: "job", runId, name: "Clerk" },
    },
    "a plugin's newer version, read before its Job": {
      open: (since) =>
        db.insert(schema.pluginReadings).values({ id: "read_1", workspaceId, pluginId: "pl1", sha: "a".repeat(40), status: "reading", createdAt: since }),
      close: () => db.delete(schema.pluginReadings),
      lasts: NOTES_MS,
      as: { kind: "plugin", name: "kit" },
    },
    // Approved, and Dispand still makes it: of a Job over already.
    "a fix from a plugin's release notes": {
      open: (since) =>
        db.insert(schema.proposals).values({
          ...{ id: "prop_1", runId, ownerId, agentId: s.agent.id, status: "approved", settledAt: since },
          ...{ items: [{ tool: "agents_update", input: {} }], notes: { readingId: "read_1", pluginId: "pl1", sha: "a", to: null, edits: [] } },
        }),
      close: () => db.delete(schema.proposals),
      lasts: NOTES_MS,
      as: { kind: "job", runId, name: "Clerk" },
    },
    // Of a Job over already: what its last call spent is still to be written.
    "a model call": {
      open: (since) =>
        db.insert(schema.spendingReservations).values({ id: "r1", workspaceId, stepRunId: step!.id, connection: "gone", micros: 0, createdAt: since }),
      close: () => db.delete(schema.spendingReservations),
      lasts: RESERVATION_TTL_MS,
      as: { kind: "job", runId, name: "Clerk" },
    },
    "a push": {
      open: (since) => db.insert(schema.pushDeliveries).values({ questionId: "q1", subscriptionId: "dev", ...sent(since) }),
      close: () => db.update(schema.pushDeliveries).set({ sending: false }),
      lasts: SENDING_MS,
      as: { kind: "delivery", count: 1 },
    },
    "a failure's push": {
      open: (since) => db.insert(schema.pushFailureDeliveries).values({ runId, subscriptionId: "dev", ...sent(since) }),
      close: () => db.update(schema.pushFailureDeliveries).set({ sending: false }),
      lasts: SENDING_MS,
      as: { kind: "delivery", count: 1 },
    },
    "a note's push": {
      open: (since) => db.insert(schema.notePushDeliveries).values({ noteId: "no1", subscriptionId: "dev", ...sent(since) }),
      close: () => db.update(schema.notePushDeliveries).set({ sending: false }),
      lasts: SENDING_MS,
      as: { kind: "delivery", count: 1 },
    },
    "an e-mail": {
      open: (since) => db.insert(schema.emailSends).values({ userId: ownerId, workspaceId, ...sent(since) }),
      close: () => db.update(schema.emailSends).set({ sending: false }),
      lasts: SENDING_MS,
      as: { kind: "delivery", count: 1 },
    },
  };
  expect(harnessId).toBeTruthy();
  for (const [what, { open, close, lasts, as }] of Object.entries(kinds)) {
    const since = new Date();
    await open(since);
    await expect(hold(context), what).rejects.toMatchObject(refusedBy([as]));
    // Another workspace's isn't in its way.
    expect(await atWork(db, "ws_b", since), what).toEqual([]);
    expect(await atWork(db, workspaceId, new Date(since.getTime() + lasts - 1000)), what).toEqual([as]);
    expect(await atWork(db, workspaceId, new Date(since.getTime() + lasts + 1000)), what).toEqual([]);
    await close();
    expect(await hold(context), what).toEqual({ held: true });
    await setHeld(context, false);
  }
  // Each counts for longer than what it stands for can last.
  expect(OPEN_CALL_MS).toBeGreaterThan(CALL_TIMEOUT_MS + LIST_TIMEOUT_MS + REFRESH_LIMIT_MS);
  expect(POLL_OPEN_MS).toBeGreaterThan(MAX_WALK_PAGES * POLL_TIMEOUT_MS);
  expect(SENDING_MS).toBeGreaterThan(EMAIL_TIMEOUT_MS);
});

test("a tool's call is open until it answers, however it is made, and a token refresh until its tokens are kept", async () => {
  const { context, db } = await setup();
  const { workspaceId, ownerId } = context;
  const actions = [{ name: "send", description: "", inputSchema: { type: "object" } }];
  const oauth = { auth: "oauth", oauthStatus: "connected", transport: "streamable-http" };
  await db
    .insert(schema.tools)
    .values({ id: "tool_mail", workspaceId, ownerId, name: "Mail", kind: "http", url: "https://mail.example.com/mcp", actions, ...oauth } as never);
  const [tool] = await db.select().from(schema.tools);
  const answers: (() => void)[] = [];
  const connector = { callAction: () => new Promise((resolve) => answers.push(() => resolve({ text: "Sent.", isError: false }))) } as never;
  const calling = new InstalledTools(db, context.secrets, connector).call(tool!, "send", {}, new AbortController().signal);
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  await expect(hold(context)).rejects.toMatchObject(refusedBy([{ kind: "tool", name: "Mail" }]));
  answers[0]!();
  expect(await calling).toMatchObject({ ok: true });
  expect(await atWork(db, workspaceId, new Date())).toEqual([]);

  const connection = createOAuthProvider(oauthStore(db, context.secrets, tool!), { kind: "use" }, "https://dispand.test", new Set());
  // The SDK reads the tokens to refresh them.
  await connection.provider.tokens({ issuer: "https://auth.example.com" } as never);
  expect(await atWork(db, workspaceId, new Date())).toEqual([{ kind: "tool", name: "Mail" }]);
  connection.release();
  await vi.waitFor(async () => expect(await atWork(db, workspaceId, new Date())).toEqual([]));

  // A person's sign-in, whether its server answers or not.
  const authorizing = vi.spyOn(context.tools, "authorize");
  for (const answer of [() => Promise.reject(new Error("unreachable")), () => Promise.resolve(null)]) {
    authorizing.mockImplementationOnce(answer as never);
    await expect(call(router.tools.authorize, { id: "tool_mail" }, { context })).rejects.toThrow();
    expect(await atWork(db, workspaceId, new Date())).toEqual([]);
  }
  authorizing.mockResolvedValueOnce({ url: new URL("https://auth.example.com/go"), pending: { state: "s", verifier: "v" } } as never);
  await call(router.tools.authorize, { id: "tool_mail" }, { context });
  expect(authorizing).toHaveBeenCalledTimes(3);
  expect(await atWork(db, workspaceId, new Date())).toEqual([]);

  // Held, neither goes.
  expect(await hold(context)).toEqual({ held: true });
  const second = new InstalledTools(db, context.secrets, connector).call(tool!, "send", {}, new AbortController().signal);
  await expect(second).rejects.toMatchObject({ cause: { code: "P0D03" } });
  expect(answers).toHaveLength(1);
});

test("a model call no budget holds has its row before it goes, of nothing, until it is given back", async () => {
  const s = await setup();
  const { db } = s;
  await call(router.spending.setBudget, { scope: "workspace", cents: null }, { context: s.context });
  const runId = await s.start();
  const step = (await db.select().from(schema.stepRuns).where(eq(schema.stepRuns.runId, runId))).find((x) => x.sessionId)!;
  const gate = await db.transaction((tx) => decide(tx, step.id, { tokens: 10, cap: 10, model: "m" }, "here"));
  if (gate.kind !== "go") throw new Error(gate.kind);
  expect(
    await db
      .select({ id: schema.spendingReservations.id, spendingId: schema.spendingReservations.spendingId, micros: schema.spendingReservations.micros })
      .from(schema.spendingReservations),
  ).toEqual([{ id: gate.ids[0], spendingId: null, micros: 0 }]);
  await releaseReservation(db, gate.ids);
  expect(await db.select().from(schema.spendingReservations)).toEqual([]);
});

/** A webhook trigger of the owner's agent, and what sends to it. */
async function hook(context: Owner, agentId: string) {
  const made = await call(
    router.triggers.create,
    { agentId, name: "Hook", instructions: "Go.", concurrency: "parallel", config: { kind: "webhook" } } as never,
    {
      context,
    },
  );
  const { path } = await call(router.triggers.replaceUrl, { id: made.id }, { context });
  const send = (key: string) => {
    const signatures = { github: null, stripe: null, hmac: null };
    const body = JSON.stringify({ key });
    const delivery = {
      secret: path.slice("/hooks/".length),
      body,
      raw: Buffer.from(body),
      signatures,
      bytes: body.length,
      contentType: "application/json",
      key,
    };
    return receiveDelivery(context.db, context.secrets, delivery).then((r) => r.result);
  };
  return { id: made.id, send };
}

test("webhooks that come while a workspace is held are kept apart from it, within the trigger's own count, and handed to it once released", async () => {
  const { context, db, agent } = await setup();
  const { id, send } = await hook(context, agent.id);
  expect(await send("before")).toBe("stored");
  await setHeld(context, true);
  expect(await send("before")).toBe("duplicate");
  for (let i = 1; i < MAX_WAITING_DELIVERIES; i++) expect(await send(`k${i}`)).toBe("stored");
  expect(await send("k1")).toBe("duplicate");
  // The one that waited before counts. Its route answers 503, and its sender sends it again.
  expect(await send("one more")).toBe("refused");
  const items = () =>
    db.select({ itemId: schema.pollItems.itemId }).from(schema.pollItems).where(eq(schema.pollItems.triggerId, id)).orderBy(schema.pollItems.firstSeen);
  expect(await items()).toEqual([{ itemId: "key:before" }]);
  // Nothing is handed over while it is held.
  await replayDeliveries(db);
  expect(await items()).toHaveLength(1);

  await setHeld(context, false);
  await replayDeliveries(db);
  await replayDeliveries(db);
  expect((await items()).map((i) => i.itemId)).toEqual(["key:before", ...Array.from({ length: MAX_WAITING_DELIVERIES - 1 }, (_, i) => `key:k${i + 1}`)]);
  expect(await db.select().from(schema.heldDeliveries)).toEqual([]);
  expect(await db.select().from(schema.audit).where(eq(schema.audit.action, "webhook.received"))).toHaveLength(MAX_WAITING_DELIVERIES);
});

test("between a release and its replay, a webhook counts the deliveries kept meanwhile: never more than its cap wait, and none twice", async () => {
  const { context, db, agent } = await setup();
  const { id, send } = await hook(context, agent.id);
  const waiting = async () =>
    (await db.select().from(schema.heldDeliveries)).length +
    (await db.select().from(schema.pollItems).where(eq(schema.pollItems.triggerId, id))).filter((i) => i.status === "deferred").length;
  await setHeld(context, true);
  for (let i = 0; i < MAX_WAITING_DELIVERIES - 1; i++) expect(await send(`k${i}`)).toBe("stored");
  await setHeld(context, false);
  const after: string[] = [];
  for (let i = 0; i < MAX_WAITING_DELIVERIES; i++) after.push(await send(i === 0 ? "k0" : `late${i}`));
  expect(after).toEqual(["duplicate", "stored", ...Array.from({ length: MAX_WAITING_DELIVERIES - 2 }, () => "full")]);
  expect(await waiting()).toBe(MAX_WAITING_DELIVERIES);
  await replayDeliveries(db);
  expect(await waiting()).toBe(MAX_WAITING_DELIVERIES);
  expect(await send("one more")).toBe("full");
});

test("work nobody waits for that fails is logged, and never left for the process to end on", async () => {
  const { engine } = await setup();
  const unhandled: unknown[] = [];
  const listen = (err: unknown) => void unhandled.push(err);
  process.on("unhandledRejection", listen);
  onTestFinished(() => void process.off("unhandledRejection", listen));
  const telemetry = await captureTelemetry();
  const { keep } = engine as unknown as { keep(work: Promise<void>): void };
  keep.call(engine, Promise.reject(new Error("lost")));
  await engine.idle();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(unhandled).toEqual([]);
  expect(telemetry.logs().map((l) => l.body)).toContain("engine.background failed");
});

/** A row past the Audit's period in each of the two workspaces. */
async function oldRows(a: Owner, ids: string[], now: Date) {
  for (const workspaceId of ids)
    await a.db.insert(schema.audit).values({
      ...{ id: `old_${workspaceId}`, workspaceId, ownerId: a.ownerId, at: new Date(now.getTime() - 800 * 86_400_000) },
      ...{ actor: { type: "scheduler" }, action: "job.started", resourceType: "job", result: "ok", details: {} },
    } as never);
  return async () => (await a.db.select({ id: schema.audit.id }).from(schema.audit).where(like(schema.audit.id, "old_%"))).map((r) => r.id);
}

test("a hold that lands in the middle of a sweep leaves its workspace out, and the others' rows still go in that pass", async () => {
  const { a, b } = await secondWorkspace(await ownerContext());
  const { db } = a;
  const now = new Date();
  const left = await oldRows(a, [a.workspaceId, b.workspaceId], now);
  const run = db.transaction.bind(db);
  // The batch read what is due, then met a hold placed since: the database refuses it whole.
  const spy = vi.spyOn(db, "transaction").mockImplementationOnce(async () => {
    await setHeld(a, true);
    return run((tx) => tx.delete(schema.audit).where(like(schema.audit.id, "old_%"))) as never;
  });
  onTestFinished(() => spy.mockRestore());
  await inScope(SYSTEM, () => sweepAudit(db, now));
  expect(await left()).toEqual([`old_${a.workspaceId}`]);
});

test("a later migration that rewrites a held workspace's row passes its hold, in its own transaction only", async () => {
  const owner = await ownerContext();
  const { db } = owner;
  await setHeld(owner, true);
  const folder = mkdtempSync(join(tmpdir(), "dispand-migrations-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  cpSync(join(import.meta.dirname, "..", "..", "drizzle"), folder, { recursive: true });
  const file = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { idx: number; when: number; tag: string }[] };
  const last = journal.entries.at(-1)!;
  journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1, tag: "9999_rename" });
  writeFileSync(file, JSON.stringify(journal));
  writeFileSync(join(folder, "9999_rename.sql"), `UPDATE "workspaces" SET "name" = "name" || ' (moved)';`);
  await migrateDb(db, folder);
  const [row] = await db.select({ name: schema.workspaces.name, heldAt: schema.workspaces.heldAt }).from(schema.workspaces);
  expect(row).toEqual({ name: "Main workspace (moved)", heldAt: expect.any(Date) });
  // Nothing of it stays on the connection.
  await expect(db.update(schema.workspaces).set({ name: "New" })).rejects.toMatchObject({ cause: { code: "P0D03" } });
});

test("a transaction that writes in several workspaces takes their locks in the order of their ids, whatever order they are given in", async () => {
  const taken: string[] = [];
  const tx = { execute: async (query: SQL) => void taken.push(String(query.queryChunks.find((c) => typeof c === "string"))) } as unknown as Tx;
  await shareHolds(tx, ["ws_c", "ws_a", "ws_b", "ws_a"]);
  expect(taken).toEqual(["ws_a", "ws_b", "ws_c"]);
});
