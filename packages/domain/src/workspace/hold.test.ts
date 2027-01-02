// @module-tag long-running
import type { Answer } from "@dispand/runner-protocol";
import { call } from "@orpc/server";
import { and, asc, eq, inArray, isNotNull, isNull, like } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import { sweepAudit } from "../audit/sweep.ts";
import { CloudRunner, noTools } from "../cloud/runner.ts";
import { storedToken } from "../connector/grants.ts";
import { memoryRateLimits } from "../connector/limits.ts";
import { type ConnectorApp, handleConnectorMcp } from "../connector/mcp.ts";
import {
  agentConsults,
  agents,
  agentToolDecisions,
  artifacts,
  attachments,
  audit,
  cloudSessions,
  connectorGrants,
  events,
  harnesses,
  heldDeliveries,
  messages,
  oauthAccessToken,
  oauthClient,
  oauthRefreshToken,
  pollItems,
  polls,
  proposals,
  questions,
  roots,
  runners,
  runs,
  spendingLimits,
  stepRuns,
  subscriptionEnrollments,
  tools as toolsTable,
  triggers,
  user,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { sweepAttachments } from "../data/files.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { TOOL_RESTARTED } from "../engine/errors.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import type { PlaceGate } from "../engine/places.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { runBound } from "../engine/views.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { ALL_TOOLS, callPlatformTool } from "../platform/call.ts";
import { askedName, exposedName } from "../platform/exposed.ts";
import { handleJobFiles } from "../platform/job-files.ts";
import { closeInterruptedItems } from "../platform/proposals.ts";
import { handleJobToolsMcp } from "../platform/tools-mcp.ts";
import { jobTokenOf } from "../platform/token.ts";
import { sweepContent } from "../retention/sweep.ts";
import { router } from "../rpc/router.ts";
import {
  asCli,
  contained,
  harnessIn,
  jobIdentity,
  jobStepOf,
  ownerContext,
  personContext,
  runnerWithClis,
  secondWorkspace,
  setHeld,
} from "../runners/test-support.ts";
import { startedJob } from "../runners/test-support-runner.ts";
import { createMcpConnector } from "../tools/mcp.ts";
import { handleToolOAuthCallback } from "../tools/oauth.ts";
import { answerItem } from "../questions/answer.ts";
import { oauthAad, stateHash } from "../tools/oauth-store.ts";
import type { PollCaller } from "../tools/poll.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { privateMail, type PrivateMail } from "../triggers/test-support-private.ts";
import { receiveDelivery, replayDeliveries } from "../triggers/webhooks.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "./authorize.ts";
import { heldRefusal } from "./gate.ts";
import { purgeArchivedPeople } from "./purge.ts";

// A held workspace (`workspace/hold.ts`): its work waits and is lost nowhere, people and connected apps read it and
// change nothing, and only the organization's owner holds or releases it. What the database refuses is in `hold-write.test.ts`.

const HELD = "Main workspace is being moved. Work starts again in a few minutes. You can read everything, but not change anything.";
const heldError = { code: "FORBIDDEN", message: HELD, data: { key: "workspace.held", values: { workspace: "Main workspace" } } };

type Owner = Awaited<ReturnType<typeof ownerContext>>;
/** The person's requests, naming the owner's organization and workspace. */
const naming = <C extends { headers: Headers }>(context: C, owner: Owner): C => ({
  ...context,
  headers: new Headers({
    cookie: context.headers.get("cookie")!,
    [ORGANIZATION_HEADER]: owner.organizationId,
    [WORKSPACE_HEADER]: owner.workspaceId,
  }),
});
const setup = async () => {
  const context = await ownerContext();
  return naming(context, context);
};
/** Held with whatever is under way, as a crash's leftovers or an older process's work would be: the owner's own hold waits for it (`at-work.test.ts`). */
const hold = (context: Owner) => setHeld(context, true);
/** What a held workspace's database refuses, as its caller meets it: nothing else may fail. */
const refused = (work: Promise<unknown>) => expect(work.catch((err: unknown) => Promise.reject(heldRefusal(err) ?? err))).rejects.toMatchObject(heldError);
/** `work`, refused by the hold or finding nothing it may do. */
const tried = (work: Promise<unknown>) =>
  work.catch((err: unknown) => {
    if (!heldRefusal(err)) throw err;
  });
const release = async (context: Owner) => {
  await call(router.organization.confirm, { password: "correct horse battery" }, { context });
  return call(router.organization.releaseWorkspace, { workspaceId: context.workspaceId }, { context });
};

async function agentIn(context: Owner, toolIds: string[] = []) {
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "acceptEdits" }, { context }));
  const agent = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"], dataTables: "all", toolIds },
    { context },
  );
  return { runnerId, harness, agent };
}

test("a schedule, a poll and a table change that fall due while held start nothing, and each starts once released, with a webhook delivery that came meanwhile", async () => {
  let now = new Date("2026-11-05T09:05:00Z");
  const context = { ...(await setup()), now: () => now };
  const { db } = context;
  const engine = new Engine(db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const mailbox = [{ id: "m1" }];
  const polled = vi.fn<PollCaller["call"]>(async () => ({ ok: true, data: [...mailbox], hasMore: false }));
  await db.insert(toolsTable).values({
    id: "tool_mail",
    workspaceId: context.workspaceId,
    ownerId: context.ownerId,
    name: "Mail",
    kind: "http",
    url: "https://mail.example.com/mcp",
    transport: "streamable-http",
    actions: [{ name: "list", description: "", inputSchema: { type: "object" }, readOnly: true }],
    pollable: ["list"],
  });
  const { agent } = await agentIn(context, ["tool_mail"]);
  const table = await call(router.tables.create, { name: "Leads" }, { context });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  const made = async (name: string, config: unknown) =>
    (await call(router.triggers.create, { agentId: agent.id, name, instructions: "Go.", concurrency: "parallel", config } as never, { context })).id;
  const ids = {
    schedule: await made("Hourly", { kind: "schedule", cron: "0 * * * *", timezone: "UTC" }),
    poll: await made("Mail", {
      kind: "poll",
      toolId: "tool_mail",
      action: "list",
      arguments: {},
      interval: 60,
      itemsPath: "",
      idPath: "id",
    }),
    table: await made("Leads", { kind: "primitive", tableId: table.id, operations: ["created"] }),
    webhook: await made("Hook", { kind: "webhook" }),
  };
  const { path } = await call(router.triggers.replaceUrl, { id: ids.webhook }, { context });
  const scheduler = new Scheduler(db, engine, { now: () => now, polls: { call: polled } });
  const tick = async () => {
    await inScope(SYSTEM, () => scheduler.tick());
    await engine.idle();
  };
  const started = async () => {
    const found = await db.select({ triggerId: runs.triggerId }).from(runs);
    return Object.fromEntries(Object.entries(ids).map(([kind, id]) => [kind, found.filter((r) => r.triggerId === id).length]));
  };
  // The poll's baseline, and nothing due yet.
  now = new Date("2026-11-05T09:10:00Z");
  await tick();
  expect(await started()).toEqual({ schedule: 0, poll: 0, table: 0, webhook: 0 });
  expect(polled).toHaveBeenCalledTimes(1);

  // A row written just before the hold: its event isn't matched yet.
  await call(router.rows.create, { tableId: table.id, values: {} }, { context });
  await hold(context);
  mailbox.push({ id: "m2" });
  const deliver = () =>
    receiveDelivery(
      db,
      context.secrets,
      {
        secret: path.slice("/hooks/".length),
        body: "{}",
        raw: Buffer.from("{}"),
        signatures: { github: null, githubEvent: null, stripe: null, hmac: null, standard: null, standardId: null, standardTimestamp: null },
        bytes: 2,
        contentType: "application/json",
        key: "guid-1",
      },
      now,
    );
  // Answered as usual and kept apart from the workspace, once however often it is sent.
  expect((await deliver()).result).toBe("stored");
  expect((await deliver()).result).toBe("duplicate");
  now = new Date("2026-11-05T10:00:10Z");
  const due = await db.select({ id: triggers.id, at: triggers.nextFireAt }).from(triggers).orderBy(asc(triggers.id));
  for (let i = 0; i < 3; i++) await tick();
  expect(await started()).toEqual({ schedule: 0, poll: 0, table: 0, webhook: 0 });
  // Due as they were: nothing polled, matched, skipped, refused or moved on.
  expect(polled).toHaveBeenCalledTimes(1);
  expect(await db.select({ id: triggers.id, at: triggers.nextFireAt }).from(triggers).orderBy(asc(triggers.id))).toEqual(due);
  expect((await db.select({ status: polls.status }).from(polls)).map((p) => p.status)).toEqual(["baseline"]);
  expect((await db.select({ at: events.processedAt }).from(events).where(eq(events.tableId, table.id))).map((e) => e.at)).toEqual([null]);
  expect(await db.select().from(pollItems).where(eq(pollItems.triggerId, ids.webhook))).toEqual([]);
  expect(await db.select().from(audit).where(eq(audit.action, "job.skipped"))).toEqual([]);

  await release(context);
  for (let i = 0; i < 3; i++) await tick();
  // Handed to its trigger, as if it had come now.
  expect((await deliver()).result).toBe("duplicate");
  expect(await db.select().from(heldDeliveries)).toEqual([]);
  expect(await started()).toEqual({ schedule: 1, poll: 1, table: 1, webhook: 1 });
  // The mail that came meanwhile is the one its Job got; the one before the hold stays the baseline.
  const items = await db.select({ itemId: pollItems.itemId, status: pollItems.status }).from(pollItems).where(eq(pollItems.triggerId, ids.poll));
  expect(items).toEqual(
    expect.arrayContaining([
      { itemId: "m1", status: "baseline" },
      { itemId: "m2", status: "started" },
    ]),
  );
  expect(await db.select().from(audit).where(eq(audit.action, "job.skipped"))).toEqual([]);
});

test("a held workspace's work waits while another workspace of its organization goes on", async () => {
  const { a, b } = await secondWorkspace(await ownerContext());
  const SAVED = new Date("2026-11-05T09:05:00Z");
  const trigger = async (context: Owner, id: string) => {
    const { agent } = await agentIn(context);
    await a.db.insert(triggers).values({
      id,
      ownerId: a.ownerId,
      agentId: agent.id,
      kind: "schedule",
      name: "Hourly",
      config: { kind: "schedule", cron: "0 * * * *", timezone: "UTC" },
      enabled: true,
      nextFireAt: new Date("2026-11-05T10:00:00Z"),
      lastCheckedAt: SAVED,
    });
  };
  await trigger(a, "trigger_a");
  await trigger(b, "trigger_b");
  const engine = new Engine(a.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  await hold(a);
  await inScope(SYSTEM, () => new Scheduler(a.db, engine, { now: () => new Date("2026-11-05T10:00:10Z") }).tick());
  await engine.idle();
  expect(await a.db.select({ triggerId: runs.triggerId }).from(runs)).toEqual([{ triggerId: "trigger_b" }]);
  // And its people work on.
  expect(await call(router.tables.create, { name: "Leads" }, { context: b })).toMatchObject({ name: "Leads" });
});

test("a workflow run stays as it is while held, and goes on once released, whatever process ticks then", async () => {
  const context = await setup();
  const { db } = context;
  const { runnerId, agent } = await agentIn(context);
  const step = (id: string, key: string) => ({ id, key, type: "agent" as const, name: key, agentId: agent.id, prompt: "Write." });
  const def: WorkflowDef = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [step("n_a", "first"), step("n_b", "second")],
    edges: [
      { from: "n_go", to: "n_a" },
      { from: "n_a", to: "n_b" },
    ],
  };
  const workflow = await call(router.workflows.create, { name: "Note" }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Note", def }, { context });
  const adapter = new FakeAdapter();
  const engine = new Engine(db, adapter);
  onTestFinished(() => engine.stop());
  const run = await engine.startRun(workflow.id);
  const stepOf = async (nodeId: string) =>
    (
      await db
        .select()
        .from(stepRuns)
        .where(and(eq(stepRuns.runId, run), eq(stepRuns.nodeId, nodeId)))
    )[0]!;
  // Written, and recorded so: `startRun` waits only until its start is handed over, and a hold that refused the record would have it go again.
  await vi.waitFor(async () => expect((await stepOf("n_a")).startDeliveredAt).not.toBeNull());
  expect(adapter.starts).toHaveLength(1);

  await hold(context);
  // The turn under way ends: its runner is told nothing was kept, and says it again later.
  const ends = async (at: Engine) => {
    await at.onHarnessEvent((await stepOf("n_a")).sessionId!, { type: "result", text: "Done." }, { runnerId, seq: 1 });
    await at.idle();
  };
  await refused(ends(engine));
  await inScope(SYSTEM, () => new Scheduler(db, engine).tick());
  await engine.idle();
  expect((await stepOf("n_a")).status).toBe("running");
  expect(await stepOf("n_b")).toMatchObject({ status: "pending", working: false, pendingAction: null });
  expect(adapter.starts).toHaveLength(1);
  expect((await db.select({ status: runs.status }).from(runs).where(eq(runs.id, run)))[0]!.status).toBe("running");

  // Released, the process stopping before it handed anything on: another one's tick does.
  await release(context);
  const later = new FakeAdapter();
  const restarted = new Engine(db, later);
  onTestFinished(() => restarted.stop());
  const tick = async (now = new Date()) => {
    await inScope(SYSTEM, () => new Scheduler(db, restarted, { now: () => now }).tick());
    await restarted.idle();
  };
  await tick();
  await ends(restarted);
  await vi.waitFor(() => expect(later.starts).toHaveLength(1));
  expect(await stepOf("n_b")).toMatchObject({ status: "running", working: true, pendingAction: null });
  // Handed on for a minute, then the release is forgotten; its step is started once.
  const releasedAt = async () => (await db.select({ at: workspaces.releasedAt }).from(workspaces))[0]!.at;
  expect(await releasedAt()).not.toBeNull();
  await tick(new Date(Date.now() + 61_000));
  expect(await releasedAt()).toBeNull();
  expect(later.starts).toHaveLength(1);
});

/** A workflow whose button calls a tool, then adds a row, and an engine whose tool calls wait for `answer`. */
async function shipping() {
  const context = await setup();
  const { db } = context;
  const table = await call(router.tables.create, { name: "Shipped" }, { context });
  await db.insert(toolsTable).values({
    id: "tool_gh",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "GitHub",
    kind: "http",
    url: "https://tools.example.com/mcp",
    transport: "streamable-http",
    actions: [{ name: "release", description: "", inputSchema: { type: "object" } }],
  });
  const def: WorkflowDef = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [
      { id: "n_tool", key: "tool", type: "tool", name: "Release", toolId: "tool_gh", action: "release", inputs: [] },
      { id: "n_data", key: "data", type: "data", name: "Add", action: "create-row", tableId: table.id, inputs: [] },
    ],
    edges: [
      { from: "n_go", to: "n_tool" },
      { from: "n_tool", to: "n_data" },
    ],
  };
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Ship", def }, { context });
  const answers: (() => void)[] = [];
  const engine = new Engine(db, new FakeAdapter(), undefined, undefined, {
    run: () => new Promise((resolve) => answers.push(() => resolve({ ok: true, outputs: { result: "done" } }))),
  });
  onTestFinished(() => engine.stop());
  const tick = async () => {
    await inScope(SYSTEM, () => new Scheduler(db, engine).tick());
  };
  const steps = async (runId: string) =>
    Object.fromEntries((await db.select().from(stepRuns).where(eq(stepRuns.runId, runId))).map((s) => [s.nodeId, s.status]));
  const added = async () => (await call(router.rows.list, { tableId: table.id }, { context })).rows.length;
  return { context, db, engine, workflow, answers, tick, steps, added };
}

test("a workflow's Tool step claimed before the hold is called once: what it answered is refused, and once released it fails as one that may have run", async () => {
  const s = await shipping();
  const runId = await s.engine.startRun(s.workflow.id);
  await vi.waitFor(() => expect(s.answers).toHaveLength(1));
  await hold(s.context);
  s.answers[0]!();
  await s.engine.idle();
  await s.tick();
  // Neither its end nor the Data step after it is kept.
  expect(await s.steps(runId)).toMatchObject({ n_tool: "running", n_data: "pending" });
  expect(await s.added()).toBe(0);
  await release(s.context);
  await s.tick();
  expect(await s.steps(runId)).toMatchObject({ n_tool: "failed" });
  expect((await s.db.select({ error: runs.error }).from(runs).where(eq(runs.id, runId)))[0]).toEqual({ error: TOOL_RESTARTED });
  expect(s.answers).toHaveLength(1);
  expect(await s.added()).toBe(0);
});

test("a workflow's Tool step, and its Data step, that come due as the workspace is held run nothing until it is released, then once", async () => {
  const s = await shipping();
  // Its run made just before the hold, as a schedule's claim makes it, and gone on with after.
  const runId = await s.engine.startRun(s.workflow.id);
  await vi.waitFor(() => expect(s.answers).toHaveLength(1));
  s.answers[0]!();
  await vi.waitFor(async () => expect(await s.steps(runId)).toMatchObject({ n_tool: "succeeded", n_data: "succeeded" }));
  // Its run closed too, or that would undo what follows.
  await s.engine.idle();
  await s.db.update(stepRuns).set({ status: "pending", outputs: null, finishedAt: null }).where(eq(stepRuns.runId, runId));
  await s.db.update(runs).set({ status: "running", finishedAt: null }).where(eq(runs.id, runId));
  await s.db
    .update(stepRuns)
    .set({ status: "succeeded" })
    .where(and(eq(stepRuns.runId, runId), inArray(stepRuns.nodeId, ["n_go", "n_tool"])));
  expect(await s.added()).toBe(1);
  await hold(s.context);
  await refused(s.engine.continueRun(runId));
  expect(await s.added()).toBe(1);
  await release(s.context);
  // The Tool step due instead.
  await s.db
    .update(stepRuns)
    .set({ status: "pending" })
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, "n_tool")));
  await hold(s.context);
  await refused(s.engine.continueRun(runId));
  await s.tick();
  expect(s.answers).toHaveLength(1);
  await release(s.context);
  await s.tick();
  await vi.waitFor(() => expect(s.answers).toHaveLength(2));
  s.answers[1]!();
  await vi.waitFor(async () => expect(await s.steps(runId)).toMatchObject({ n_tool: "succeeded", n_data: "succeeded" }));
  expect(await s.added()).toBe(2);
});

test("one held workspace never fails the others' batch: the sweeps and the purge do theirs and leave its rows as they are until its release", async () => {
  const { a, b } = await secondWorkspace(await ownerContext());
  const { db } = a;
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
  for (const w of [a, b]) {
    await db.insert(audit).values({
      id: `old_${w.workspaceId}`,
      workspaceId: w.workspaceId,
      ownerId: a.ownerId,
      at: ago(800),
      actor: { type: "scheduler" },
      action: "job.started",
      resourceType: "job",
      result: "ok",
      details: {},
    });
    await db.insert(events).values({
      id: `ev_${w.workspaceId}`,
      workspaceId: w.workspaceId,
      tableId: "tb_gone",
      rowId: "row_gone",
      operation: "created",
      changedFieldIds: [],
      actor: { type: "user", userId: a.ownerId },
      before: {},
      after: { f1: "Said" },
      createdAt: ago(800),
      processedAt: ago(800),
    });
    await db.insert(attachments).values({
      id: `att_${w.workspaceId}`,
      workspaceId: w.workspaceId,
      ownerId: a.ownerId,
      name: "a.png",
      mime: "image/png",
      size: 1,
      image: true,
      createdAt: ago(2),
    });
    // Someone deleted long ago, who made something in this workspace alone.
    const id = `user_${w.workspaceId}`;
    await db.insert(user).values({ id, name: id, email: `${id}@example.com`, archivedAt: ago(800), archivedBy: a.organizationId });
    await db
      .insert(toolsTable)
      .values({ id: `tool_${w.workspaceId}`, workspaceId: w.workspaceId, ownerId: id, name: "Theirs", kind: "http", url: "https://t.example.com" } as never);
  }
  // A change its Job's approved proposal was cut short at, long ago.
  const { runId } = await jobIdentity(a);
  const item = { tool: "agents_create", input: {}, usedAt: ago(1).toISOString(), pending: true as const };
  await db.insert(proposals).values({ id: "prop_cut", runId, ownerId: a.ownerId, agentId: "agent_gone", status: "approved", items: [item] });
  const cut = async () => (await db.select({ items: proposals.items }).from(proposals))[0]!.items[0]!.pending;
  const left = async () => ({
    audit: (await db.select({ id: audit.id }).from(audit).where(like(audit.id, "old_%"))).map((r) => r.id).sort(),
    events: (
      await db
        .select({ id: events.id })
        .from(events)
        .where(and(like(events.id, "ev\\_%"), isNull(events.contentRemovedAt)))
    )
      .map((r) => r.id)
      .sort(),
    files: (await db.select({ id: attachments.id }).from(attachments)).map((r) => r.id).sort(),
    people: (await db.select({ id: user.id }).from(user).where(isNotNull(user.archivedAt))).map((r) => r.id).sort(),
  });
  const sweeps = () =>
    inScope(SYSTEM, async () => {
      await closeInterruptedItems(db, now);
      await sweepAudit(db, now);
      await sweepContent(db, now);
      await sweepAttachments(db, a.files, now);
      await purgeArchivedPeople({ db, engine: a.engine }, now);
    });
  const id = a.workspaceId;
  await setHeld(a, true);
  await sweeps();
  const theirs = { audit: [`old_${id}`], events: [`ev_${id}`], files: [`att_${id}`] };
  // Deleting a person records it in each of the organization's workspaces, so with one held, theirs waits too.
  expect(await left()).toEqual({ ...theirs, people: [`user_${id}`, "user_ws_b"].sort() });
  expect(await cut()).toBe(true);
  await setHeld(a, false);
  await sweeps();
  expect(await left()).toEqual({ audit: [], events: [], files: [], people: [] });
  expect(await cut()).toBeUndefined();
});

test("only the organization's owner holds and releases a workspace, each once in its Audit", async () => {
  const owner = await setup();
  const manager = naming(await personContext(owner, "user_mo", "manager"), owner);
  const plain = naming(await personContext(owner, "user_bo", "member"), owner);
  const job = await jobIdentity(owner);
  const { workspaceId } = owner;
  const isHeld = async () => (await call(router.workspace.held, undefined, { context: plain })).held;
  for (const context of [manager, plain, { ...owner, job }])
    for (const procedure of [router.organization.holdWorkspace, router.organization.releaseWorkspace])
      await expect(call(procedure, { workspaceId }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(ALL_TOOLS.filter((t) => t.path === "organization.holdWorkspace" || t.path === "organization.releaseWorkspace")).toEqual([]);
  expect(await isHeld()).toBe(false);

  // Its Job at work, or on a runner without containers, it isn't held (`at-work.test.ts`, `open-sessions.test.ts`).
  await owner.engine.stopRun(job.runId);
  for (const { id } of await owner.db.select({ id: runners.id }).from(runners)) await contained(owner.db, id);
  // Asked twice, it is held once.
  const byOwner = () => call(router.organization.holdWorkspace, { workspaceId }, { context: owner });
  expect([await byOwner(), await byOwner()]).toEqual([{ held: true }, { held: true }]);
  expect(await isHeld()).toBe(true);
  for (const context of [manager, plain, { ...owner, job }])
    await expect(call(router.organization.releaseWorkspace, { workspaceId }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect([await release(owner), await release(owner)]).toEqual([{ held: false }, { held: false }]);
  expect(await isHeld()).toBe(false);
  expect(
    await owner.db
      .select({ action: audit.action, workspaceId: audit.workspaceId, actor: audit.actor, resourceId: audit.resourceId, details: audit.details })
      .from(audit)
      .where(inArray(audit.action, ["workspace.held", "workspace.released"]))
      .orderBy(asc(audit.at)),
  ).toEqual(
    ["workspace.held", "workspace.released"].map((action) => ({
      action,
      workspaceId,
      actor: { type: "user", userId: owner.ownerId },
      resourceId: workspaceId,
      details: {},
    })),
  );
  // Another organization's workspace is not found.
  await expect(call(router.organization.holdWorkspace, { workspaceId: "ws_elsewhere" }, { context: owner })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

/** What `procedure` answers: its result's place, or the refusal's words. */
const said = (procedure: unknown, input: unknown, context: unknown) =>
  Promise.resolve(call(procedure as never, input as never, { context: context as never })).then(
    () => "went through",
    (e: unknown) => (e as Error).message,
  );

test("while held, what a person changes is refused with the sentence, whichever write meets the hold, and nothing is left of it", async () => {
  const owner = { ...(await setup()), deleteWorkspaces: true };
  const { db, organizationId, workspaceId } = owner;
  await db.insert(workspaces).values({ id: "ws_b", organizationId });
  await personContext(owner, "user_bo", "member");
  const { runId } = await jobIdentity(owner);
  const [step] = await db
    .select({ id: stepRuns.id })
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
  await db.insert(messages).values({ id: "msg_1", runId, stepRunId: step!.id, role: "assistant", text: "Here." });
  await db.insert(artifacts).values({ id: "art_1", runId, stepRunId: step!.id, messageId: "msg_1", title: "Chart", format: "svg", code: "<svg/>" });
  const { agent, runnerId } = await agentIn(owner);
  const { triggerId } = await call(router.agents.chat, { agentId: agent.id }, { context: owner });
  const { runId: chatId } = await call(router.jobs.start, { triggerId }, { context: owner });
  const table = await call(router.tables.create, { name: "Leads" }, { context: owner });
  const row = await call(router.rows.create, { tableId: table.id, values: {} }, { context: owner });
  const scope = { organizationId, workspaceId };
  const { token } = await call(router.workspace.invite, { ...scope, email: "grace@example.com", role: "member" }, { context: owner });
  const { token: own } = await call(router.workspace.invite, { ...scope, email: "ada@example.com", role: "member" }, { context: owner });
  const changes: [string, unknown, unknown][] = [
    ["tables.create", router.tables.create, { name: "More" }],
    ["rows.update", router.rows.update, { id: row.id, values: {} }],
    ["rows.delete", router.rows.delete, { ids: [row.id] }],
    ["agents.delete", router.agents.delete, { id: agent.id }],
    ["jobs.start", router.jobs.start, { triggerId }],
    ["runs.sendChat", router.runs.sendChat, { runId: chatId, text: "Hello." }],
    ["runs.stop", router.runs.stop, { runId: chatId }],
    ["runs.share", router.runs.share, { runId: chatId, version: 0 }],
    ["artifacts.setConsent", router.artifacts.setConsent, { id: "art_1", given: true }],
    ["runners.revoke", router.runners.revoke, { runnerId }],
    // It writes nothing here, and asks the runner.
    ["runners.installUpdate", router.runners.installUpdate, { runnerId }],
    ["workspace.invite", router.workspace.invite, { ...scope, email: "eve@example.com", role: "member" }],
    ["workspace.acceptInvitation", router.workspace.acceptInvitation, { token: own }],
    ["workspace.registerInvitation", router.workspace.registerInvitation, { token, email: "grace@example.com", name: "Grace", password: "a long password" }],
    ["workspace.removePerson", router.workspace.removePerson, { ...scope, userId: "user_bo" }],
    ["workspace.rename", router.workspace.rename, { name: "Other" }],
    ["workspace.setTeamPermission", router.workspace.setTeamPermission, { team: "members", permission: "tools", held: true }],
    ["workspace.updateAdmins", router.workspace.updateAdmins, { add: ["user_bo"] }],
    ["workspace.setRole", router.workspace.setRole, { userId: "user_bo", role: "manager" }],
    ["organization.assign", router.organization.assign, { workspaceId, userId: "user_bo", role: "manager" }],
    ["organization.unassign", router.organization.unassign, { workspaceId, userId: "user_bo" }],
    [
      "organization.invite",
      router.organization.invite,
      {
        email: "eve@example.com",
        workspaces: [
          { workspaceId: "ws_b", role: "member" },
          { workspaceId, role: "member" },
        ],
      },
    ],
    ["organization.removeMember", router.organization.removeMember, { userId: "user_bo" }],
    ["organization.archiveMember", router.organization.archiveMember, { userId: "user_bo" }],
    ["organization.transferOwnership", router.organization.transferOwnership, { userId: "user_bo" }],
  ];
  await hold(owner);
  const rows = async () => (await db.select({ id: audit.id }).from(audit)).length;
  const before = await rows();
  const answers = [];
  for (const [path, procedure, input] of changes) answers.push([path, await said(procedure, input, { ...owner, resHeaders: new Headers() })]);
  // Taking a person out of the organization changes every workspace: the owner is told to cancel the move first.
  const removal = "Main workspace is being moved: cancel the move first, then try again.";
  expect(answers).toEqual(changes.map(([path]) => [path, /^organization\.(removeMember|archiveMember)$/.test(path) ? removal : HELD]));
  expect(await rows()).toBe(before);
  expect(await db.select({ id: user.id }).from(user).where(eq(user.email, "grace@example.com"))).toEqual([]);
  // And every page still opens, the Inbox, which may move an item on as it is read, included.
  const reads: [string, unknown, unknown][] = [
    ["questions.list", router.questions.list, { status: "pending" }],
    ["questions.notices", router.questions.notices, { status: "pending" }],
    ["questions.count", router.questions.count, undefined],
    ["questions.setups", router.questions.setups, undefined],
    ["runs.conversations", router.runs.conversations, {}],
    ["runs.get", router.runs.get, { runId: chatId }],
    ["jobs.list", router.jobs.list, {}],
    ["agents.list", router.agents.list, undefined],
    ["tables.list", router.tables.list, undefined],
    ["rows.list", router.rows.list, { tableId: table.id }],
    ["pages.list", router.pages.list, undefined],
    ["runners.list", router.runners.list, undefined],
    ["organization.directory", router.organization.directory, undefined],
  ];
  const readings = [];
  for (const [path, procedure, input] of reads) readings.push([path, await said(procedure, input, { ...owner, resHeaders: new Headers() })]);
  expect(readings).toEqual(reads.map(([path]) => [path, "went through"]));
});

test("a held workspace is read, a person's own profile and devices change, and it is changed again once released", async () => {
  const owner = await setup();
  const plain = naming(await personContext(owner, "user_bo", "member"), owner);
  await call(router.tables.create, { name: "Leads" }, { context: owner });
  await hold(owner);
  for (const context of [owner, plain]) {
    await expect(call(router.tables.create, { name: "More" }, { context })).rejects.toMatchObject(heldError);
    expect((await call(router.tables.list, undefined, { context })).map((t) => t.name)).toEqual(["Leads"]);
    expect(await call(router.profile.update, { description: "I like short answers." }, { context })).toBeDefined();
  }
  const device = { endpoint: "https://push.example.com/1", keys: { p256dh: "key", auth: "auth" }, language: "en" as const };
  await call(router.push.subscribe, device, { context: plain });
  await call(router.push.unsubscribe, { endpoint: device.endpoint }, { context: plain });
  await release(owner);
  expect(await call(router.tables.create, { name: "More" }, { context: plain })).toMatchObject({ name: "More" });
});

/** An agent with a mail tool whose `send_reply` asks its person first, and an engine whose sessions `adapter` records. */
async function mailDesk() {
  const base = await setup();
  const { db } = base;
  const replies: unknown[] = [];
  const server = await startFakeMcp([
    {
      name: "send_reply",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      call: (args) => (replies.push(args), { content: [{ type: "text", text: "sent" }] }),
    },
  ]);
  onTestFinished(() => server.close());
  const adapter = new FakeAdapter();
  const engine = new Engine(db, adapter, undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  const context = { ...base, engine, tools: createMcpConnector({ appUrl: "https://dispand.test" }) };
  const mail = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const { agent, harness, runnerId } = await agentIn(context, [mail.id]);
  const scheduler = new Scheduler(db, engine);
  const tick = async () => {
    await inScope(SYSTEM, () => scheduler.tick());
    await engine.idle();
  };
  let seq = 0;
  const emit = async (runId: string, event: Parameters<Engine["onHarnessEvent"]>[1]) => {
    await engine.onHarnessEvent((await jobStepOf(db, runId)).sessionId!, event, { runnerId, seq: ++seq });
    await engine.idle();
  };
  /** Its session asks its person, as the runner does; the question's id. */
  const ask = async (runId: string, payload: Extract<Parameters<Engine["onHarnessEvent"]>[1], { type: "question" }>["payload"]) => {
    const questionId = `rq_${seq + 1}`;
    await emit(runId, { type: "question", questionId, payload });
    return (await db.select().from(questions).where(eq(questions.runnerQuestionId, questionId)))[0]!;
  };
  const statusOf = async (runId: string) => (await db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0]!.status;
  const button = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const start = async () => {
    const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context });
    await engine.idle();
    return runId;
  };
  return { context, db, adapter, engine, agent, harness, runnerId, replies, tick, emit, ask, statusOf, start };
}

const WHICH = { kind: "choice" as const, questions: [{ question: "Which?", header: "", multiSelect: false, options: [{ label: "A", description: "" }] }] };
const A = { kind: "choice" as const, answers: { "Which?": "A" } };

test("a Job running when the hold starts changes nothing more and calls no tool of its agent's, then goes on once released", async () => {
  const s = await mailDesk();
  const { context, db, agent } = s;
  await db.insert(agentToolDecisions).values({ agentId: agent.id, toolId: (await db.select().from(toolsTable))[0]!.id, action: "send_reply", decision: "run" });
  const table = await call(router.tables.create, { name: "Leads" }, { context });
  const runId = await s.start();
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  const job = { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: agent.id };
  const token = jobTokenOf(context.secrets, run!)!;
  const asJob = (at: string, body: unknown) =>
    new Request(`https://dispand.test${at}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify(body),
    });
  const mcp = async (method: string, params: unknown) => {
    const text = await (await handleJobToolsMcp(asJob("/mcp/job/tools", { jsonrpc: "2.0", id: 1, method, params }), context)).text();
    return (JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text) as { result: unknown }).result;
  };
  const [action] = ((await mcp("tools/list", {})) as { tools: { name: string }[] }).tools;
  const reply = (text: string) => mcp("tools/call", { name: action!.name, arguments: { text } });
  const add = () => callPlatformTool(context, job, "rows_create", { tableId: table.id, values: {} });
  // Its tool runs unasked: nothing but its claim is written before it is called.
  expect(await reply("One.")).toMatchObject({ content: [{ text: "sent" }] });
  await hold(context);
  expect(await reply("Two.")).toEqual({ content: [{ type: "text", text: HELD }], isError: true });
  expect(s.replies).toEqual([{ text: "One." }]);
  expect(await add()).toEqual({ ok: false, error: HELD });
  expect(await callPlatformTool(context, job, "rows_list", { tableId: table.id })).toMatchObject({ ok: true });
  expect((await handleJobFiles(asJob("/mcp/job/files", { files: [{ name: "a.txt", base64: "eA==" }] }), context)).status).toBe(403);
  expect(await db.select().from(attachments)).toEqual([]);
  await refused(s.emit(runId, { type: "result", text: "Replied." }));
  expect(await s.statusOf(runId)).toBe("running");
  await release(context);
  expect(await add()).toMatchObject({ ok: true });
  await s.emit(runId, { type: "result", text: "Replied." });
  expect(await s.statusOf(runId)).toBe("succeeded");
});

test("while held, no answer is taken: a Job that waits for one does nothing until its workspace is released", async () => {
  const s = await mailDesk();
  const { context, db } = s;
  const runId = await s.start();
  const [mail] = await db.select().from(toolsTable).where(eq(toolsTable.name, "Mail"));
  const toolName = askedName(exposedName(mail!, "send_reply"));
  const approval = await s.ask(runId, { kind: "permission", toolName, input: { text: "One." }, canAlwaysAllow: false });
  const question = await s.ask(runId, WHICH);
  await hold(context);
  const answer = (questionId: string, given: Answer) => call(router.questions.answer, { questionId, answer: given }, { context });
  const allow = { kind: "permission" as const, decision: "allow" as const };
  for (const given of [allow, { ...allow, decision: "deny" as const }, { ...allow, remember: "run" as const }, { ...allow, remember: "always" as const }])
    await refused(answer(approval.id, given));
  await refused(answer(question.id, A));
  // Nor one whose request was let in just before the hold.
  await refused(answerItem(context, { userId: context.ownerId, workspaceId: context.workspaceId }, approval.id, allow));
  await s.tick();
  await s.engine.idle();
  expect(s.adapter.answers).toEqual([]);
  expect(await db.select({ status: questions.status }).from(questions)).toEqual([{ status: "pending" }, { status: "pending" }]);
  expect(await jobStepOf(db, runId)).toMatchObject({ working: false });

  await release(context);
  await answer(approval.id, allow);
  await answer(question.id, A);
  await s.engine.idle();
  expect(s.adapter.answers.map(([, id]) => id)).toEqual([approval.runnerQuestionId, question.runnerQuestionId]);
});

type Desk = Awaited<ReturnType<typeof mailDesk>>;
/** A Job waiting for an answer, and how often that reached its session since. */
async function asking(s: Desk, payload = WHICH) {
  const runId = await s.start();
  const q = await s.ask(runId, payload);
  const got = () => s.adapter.answers.filter(([, id]) => id === q.runnerQuestionId).length;
  const answer = () => call(router.questions.answer, { questionId: q.id, answer: A }, { context: s.context });
  return { runId, q, got, answer };
}
/** The answer goes to a runner that is away: owed, for its runner to miss. */
async function missed(s: Desk) {
  const job = await asking(s);
  s.adapter.online = false;
  await job.answer();
  await s.engine.idle();
  s.adapter.online = true;
  s.adapter.answers = [];
  return job;
}
const route = { hop: 3 as const, reason: "orgOwner" as const, tried: [] };

/**
 * Every way something reaches a Job, or lets a waiting step of it go on: each sets one up, holds the workspace, then does
 * what would deliver it. `got`: how much its session got. `go`: what comes again once released, from a person or a runner.
 */
const DELIVERIES: Record<string, (s: Desk) => Promise<{ runId: string; got: () => number; go?: () => Promise<unknown> }>> = {
  "an answer that waits for a free place": async (s) => {
    await s.db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, s.harness.id));
    const job = await asking(s);
    const working = await s.start();
    await job.answer();
    await hold(s.context);
    const ends = () => s.emit(working, { type: "result", text: "Done." });
    await refused(ends());
    return { ...job, go: ends };
  },
  "an answer a lost session's resume carries": async (s) => {
    const { runId } = await missed(s);
    await hold(s.context);
    const before = s.adapter.starts.length;
    const back = () => s.engine.reconcile(s.runnerId, []);
    await tried(back());
    return { runId, got: () => s.adapter.starts.length - before, go: back };
  },
  "an answer kept while its root was paused at a checkpoint": async (s) => {
    const job = await asking(s);
    const [run] = await s.db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, job.runId));
    const root = eq(roots.id, run!.rootId!);
    await s.db.update(roots).set({ state: "paused" }).where(root);
    await job.answer();
    await s.db.update(roots).set({ state: "going" }).where(root);
    await hold(s.context);
    await tried(s.engine.deliver((await jobStepOf(s.db, job.runId)).id));
    return job;
  },
  "an answer kept by a reached budget, as its period resets": async (s) => {
    const job = await asking(s);
    const { workspaceId } = s.context;
    await s.db.insert(spendingLimits).values({ id: "lim", workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 0 });
    await job.answer();
    expect((await jobStepOf(s.db, job.runId)).pendingAction).toMatchObject({ kind: "deliver", paused: "budget" });
    await s.db.delete(spendingLimits);
    await hold(s.context);
    await s.tick();
    // Still marked by the budget, and no Audit row says it went on.
    expect((await jobStepOf(s.db, job.runId)).pendingAction).toMatchObject({ kind: "deliver", paused: "budget" });
    expect(await s.db.select().from(audit).where(eq(audit.action, "budget.resumed"))).toEqual([]);
    return job;
  },
  "a question nobody answered at its last hop": async (s) => {
    const job = await asking(s);
    await s.db
      .update(questions)
      .set({ route, answerBy: new Date(Date.now() - 1000) })
      .where(eq(questions.id, job.q.id));
    await hold(s.context);
    await s.tick();
    expect((await s.db.select({ status: questions.status }).from(questions).where(eq(questions.id, job.q.id)))[0]!.status).toBe("pending");
    return job;
  },
  "a question whose person may no longer be asked, as it is read": async (s) => {
    const job = await asking(s);
    await s.db.update(questions).set({ route }).where(eq(questions.id, job.q.id));
    await s.db.update(agents).set({ escalateMode: "disabled" }).where(eq(agents.id, s.agent.id));
    const read = () => s.engine.checkEscalation(job.q.id, { type: "user", userId: s.context.ownerId });
    await hold(s.context);
    await refused(read());
    expect((await s.db.select({ status: questions.status }).from(questions).where(eq(questions.id, job.q.id)))[0]!.status).toBe("pending");
    return { ...job, go: read };
  },
  "a consult its agent answers": async (s) => {
    await s.db.update(harnesses).set({ maxWorking: 2 }).where(eq(harnesses.id, s.harness.id));
    const expert = await call(router.agents.create, { name: "Expert", harnessId: s.harness.id, systemPrompt: "" }, { context: s.context });
    await s.db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, s.agent.id));
    await s.db.insert(agentConsults).values({ agentId: s.agent.id, consultedId: expert.id });
    const runId = await s.start();
    const q = await s.ask(runId, { kind: "consult", agentId: expert.id, question: "What is it?" });
    const consulted = (await s.db.select().from(questions).where(eq(questions.id, q.id)))[0]!.consultRunId!;
    await hold(s.context);
    const answered = () => s.emit(consulted, { type: "result", text: "A." });
    await refused(answered());
    return { runId, got: () => s.adapter.answers.filter(([, id]) => id === q.runnerQuestionId).length, go: answered };
  },
  "a consent let in just before the hold": async (s) => {
    const { job, consent } = await awaitingConsent(s);
    await hold(s.context);
    await refused(consent());
    return { ...job, go: consent };
  },
  "a consent given just before the hold, its answer not gone yet": async (s) => {
    const { job } = await awaitingConsent(s);
    await s.db
      .update(questions)
      .set({ consent: { state: "given", enrollmentId: "enr_1", userId: s.context.ownerId, at: new Date().toISOString() } })
      .where(eq(questions.id, job.q.id));
    await hold(s.context);
    await tried(s.engine.deliver((await jobStepOf(s.db, job.runId)).id));
    return job;
  },
};

/** A Job on its owner's own subscription, whose question a manager answered: it waits for the owner's consent. */
async function awaitingConsent(s: Desk) {
  const { workspaceId, ownerId: userId } = s.context;
  await s.db
    .insert(subscriptionEnrollments)
    .values({ id: "enr_1", workspaceId, runnerId: s.runnerId, userId, harness: "claude-code", identity: `sha256:${"a".repeat(64)}` });
  const manager = { ...naming(await personContext(s.context, "user_max", "manager"), s.context), engine: s.engine };
  const job = await asking(s);
  await s.db.update(questions).set({ ownerId: "user_max", addresseeId: "user_max", route: null }).where(eq(questions.id, job.q.id));
  await call(router.questions.answer, { questionId: job.q.id, answer: A }, { context: manager });
  await s.engine.idle();
  expect((await s.db.select({ consent: questions.consent }).from(questions).where(eq(questions.id, job.q.id)))[0]!.consent).toMatchObject({
    state: "awaiting",
  });
  return { job, consent: () => s.engine.consent(job.q.id, userId, workspaceId) };
}

test.each(Object.entries(DELIVERIES))("while held, nothing is delivered to a Job, which waits as it was until released: %s", async (_path, arrange) => {
  const s = await mailDesk();
  const { runId, got, go } = await arrange(s);
  await s.engine.idle();
  for (let i = 0; i < 2; i++) await s.tick();
  expect(got()).toBe(0);
  expect(["running", "waiting"]).toContain(await s.statusOf(runId));
  await release(s.context);
  await go?.();
  for (let i = 0; i < 2; i++) await s.tick();
  await vi.waitFor(() => expect(got()).toBe(1));
});

test("a hold that comes once a delivery was decided is met as it is written, to a runner's session and to a cloud one, which take it once released", async () => {
  const s = await startedJob();
  const { db, workspaceId } = s.context;
  const owner = naming(s.context, s.context);
  const held = (on: boolean) => (on ? hold(owner) : release(owner));
  // An answer given, on its way to the runner and to a cloud session under the same id.
  const id = await s.consulted("A.", false);
  const { stepRunId, runnerQuestionId, payload, answer } = runBound(await s.question(id));
  const adapter = new CliHarnessAdapter(db, s.context.hub, s.context.secrets);
  const toRunner = () => adapter.answer(s.sessionId, runnerQuestionId!, answer!, undefined, { table: "questions", id, orphaned: false });
  const { harnessId } = await harnessIn(db, workspaceId, s.context.ownerId);
  const cloud = new CloudRunner(db, s.context.secrets, { tools: noTools, claimTurn: async () => false });
  await db.insert(cloudSessions).values({
    id: s.sessionId,
    stepRunId: stepRunId!,
    harnessId,
    start: { sessionId: s.sessionId } as never,
    items: [{ role: "assistant", text: "", toolCalls: [{ id: "c1", name: "ask", args: {} }], raw: null }],
    pending: { questionId: runnerQuestionId!, callId: "c1", payload },
    status: "waiting",
  });
  // A chat's message as well.
  await db.insert(messages).values({ id: "msg_owed", runId: s.runId, stepRunId: stepRunId!, role: "user", text: "And?" });
  const message = () => adapter.send(s.sessionId, "And?", [], { table: "messages", id: "msg_owed" });
  const toCloud = () => cloud.answer(s.sessionId, runnerQuestionId!, answer!);
  const status = async () => (await db.select({ status: cloudSessions.status }).from(cloudSessions))[0]!.status;
  // What its runner still had to say is said, each event's seq recorded too (written after its own write): nothing of it
  // meets the hold, which would end its connection.
  await vi.waitFor(async () => {
    const step = await jobStepOf(db, s.runId);
    expect(step.inputsReceived).toBe(step.inputsNumbered);
    expect(step.cliSessionId).not.toBeNull();
    expect((await db.select({ seq: runners.lastSeq }).from(runners).where(eq(runners.id, s.runnerId)))[0]!.seq).toBe(s.machine.seq);
  });
  await held(true);
  await refused(toRunner());
  await refused(message());
  await refused(toCloud());
  expect((await db.select({ input: questions.input }).from(questions).where(eq(questions.id, id)))[0]!.input).toBeNull();
  expect(await status()).toBe("waiting");
  await held(false);
  expect([await toRunner(), await message(), await toCloud()]).toEqual([true, true, true]);
  expect(await status()).toBe("running");
  await cloud.close();
});

test("while held, a paused root's Approval is refused and stays, and so is one no session waits on", async () => {
  const s = await mailDesk();
  const { context, db } = s;
  const runId = await s.start();
  const [run] = await db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, runId));
  await db.update(roots).set({ state: "paused" }).where(eq(roots.id, run!.rootId!));
  const approval = {
    ownerId: context.ownerId,
    addresseeId: context.ownerId,
    runId,
    placement: "notifications" as const,
    kind: "approval" as const,
    payload: { kind: "permission" as const, toolName: "request_approval", input: {}, canAlwaysAllow: false },
    status: "pending" as const,
  };
  await db.insert(questions).values([
    { ...approval, id: "q_root", rootId: run!.rootId },
    { ...approval, id: "q_step" },
  ]);
  await hold(context);
  const answer = (questionId: string) => call(router.questions.answer, { questionId, answer: { kind: "permission", decision: "allow" } }, { context });
  const states = () => db.select({ state: roots.state }).from(roots).where(eq(roots.id, run!.rootId!));
  for (const id of ["q_root", "q_step"]) await refused(answer(id));
  expect(await db.select({ status: questions.status }).from(questions)).toEqual([{ status: "pending" }, { status: "pending" }]);
  expect(await states()).toEqual([{ state: "paused" }]);
  await release(context);
  for (const id of ["q_root", "q_step"]) await answer(id);
  expect(await states()).toEqual([{ state: "going" }]);
});

test.each([false, true])(
  "an answer kept while its root was paused goes from the process with the runner once another process approves the checkpoint (held: %s)",
  async (held) => {
    const s = await mailDesk();
    const { context, db } = s;
    // Another process on the same database: the runner's connection isn't its own, so its gate refuses every place.
    const elsewhere: PlaceGate = {
      admits: () => false,
      drives: () => false,
      carry: { interrupt: async () => "failed", steer: async () => false, stop: async () => false },
    };
    const adapter = new FakeAdapter();
    const other = new Engine(db, adapter, undefined, undefined, undefined, context.secrets, elsewhere);
    onTestFinished(() => other.stop());
    const runId = await s.start();
    const q = await s.ask(runId, WHICH);
    const [run] = await db.select({ rootId: runs.rootId }).from(runs).where(eq(runs.id, runId));
    await db.update(roots).set({ state: "paused" }).where(eq(roots.id, run!.rootId!));
    await db.insert(questions).values({
      id: "q_root",
      ownerId: context.ownerId,
      addresseeId: context.ownerId,
      runId,
      rootId: run!.rootId,
      placement: "notifications",
      kind: "approval",
      payload: { kind: "permission", toolName: "checkpoint", input: {}, canAlwaysAllow: false },
      status: "pending",
    });
    await call(router.questions.answer, { questionId: q.id, answer: A }, { context });
    await s.engine.idle();
    expect(s.adapter.answers).toEqual([]);
    expect(await jobStepOf(db, runId)).toMatchObject({ working: false, queuedAt: null, pendingAction: { kind: "deliver" } });
    await call(
      router.questions.answer,
      { questionId: "q_root", answer: { kind: "permission", decision: "allow" } },
      { context: { ...context, engine: other } },
    );
    await other.idle();
    expect(await db.select({ state: roots.state }).from(roots).where(eq(roots.id, run!.rootId!))).toEqual([{ state: "going" }]);
    expect([...adapter.answers, ...s.adapter.answers]).toEqual([]);
    // The process with the runner's connection is told.
    const step = await jobStepOf(db, runId);
    const told = async () => {
      await s.engine.deliver(step.id);
      await s.engine.idle();
    };
    if (held) {
      await hold(context);
      await tried(told());
      expect(s.adapter.answers).toEqual([]);
      await release(context);
    }
    await told();
    expect(s.adapter.answers).toEqual([[step.sessionId, q.runnerQuestionId, A]]);
    expect(adapter.answers).toEqual([]);
  },
);

test("a connected app reads a held workspace in the conversation it has, and neither starts one nor changes anything", async () => {
  const owner = await setup();
  const { db, ownerId: userId, organizationId, workspaceId } = owner;
  await ensureAssistant(db, userId, (await harnessIn(db, workspaceId, userId)).harnessId, workspaceId);
  const client = "https://claude.ai/oauth/mcp-oauth-client-metadata";
  await db.insert(oauthClient).values({ id: "c1", clientId: client, redirectUris: ["https://claude.ai/api/mcp/auth_callback"] });
  await db.insert(connectorGrants).values({ id: "g1", userId, organizationId, workspaceId, clientId: client, label: "Claude" });
  const issued = { clientId: client, userId, referenceId: "g1", scopes: ["offline_access"], createdAt: new Date() };
  await db.insert(oauthRefreshToken).values({ id: "r1", token: "refresh-g1", expiresAt: new Date(Date.now() + 86_400_000), ...issued });
  const token = "dc_g1-access-0123456789";
  await db.insert(oauthAccessToken).values({
    id: "a1",
    // The hash of a token the test made, not a token.
    // nosemgrep
    token: storedToken(token),
    refreshId: "r1",
    expiresAt: new Date(Date.now() + 3_600_000),
    resources: ["https://dispand.test/mcp"],
    ...issued,
  });
  const app = { ...owner, authDb: db, rateLimits: memoryRateLimits(), appUrl: "https://dispand.test" } as ConnectorApp;
  const asked = async (method: string, params: unknown) => {
    const response = await handleConnectorMcp(
      new Request("https://dispand.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      app,
    );
    const text = await response.text();
    return (JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text) as { result: { tools: { name: string }[]; content: { text: string }[]; isError?: boolean } })
      .result;
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await asked("tools/call", { name, arguments: args });
    return { isError: !!result.isError, text: result.content[0]!.text };
  };
  // Every tool it lists is a platform tool, or one of the connector's own.
  const own = (await asked("tools/list", {})).tools.map((t) => t.name).filter((name) => !ALL_TOOLS.some((t) => t.name === name));
  expect(own.sort()).toEqual(["answer_status", "request_approval", "stem_start"]);

  await hold(owner);
  // With no conversation yet, a read would have to start one.
  for (const name of ["stem_start", "tables_list", "tables_create", "request_approval"])
    expect(await tool(name, name === "tables_create" ? { name: "Leads" } : name === "request_approval" ? { message: "Go?" } : {})).toEqual({
      isError: true,
      text: HELD,
    });
  expect(await db.select({ id: runs.id }).from(runs)).toEqual([]);

  await release(owner);
  const { conversation } = JSON.parse((await tool("stem_start")).text) as { conversation: string };
  await hold(owner);
  expect(await tool("tables_list", { conversation })).toMatchObject({ isError: false });
  const sentence = expect.stringContaining(HELD) as string;
  expect(await tool("tables_create", { conversation, name: "Leads" })).toEqual({ isError: true, text: sentence });
  expect((await tool("answer_status", { conversation, approval: "q_none" })).text).toContain("Not found");
  // Showing a Job writes a card in the conversation.
  expect((await tool("jobs_show", { conversation, id: conversation })).isError).toBe(true);
  // A change its conversation's Job makes for it, as an approved proposal's, waits too.
  const [run] = await db.select().from(runs);
  const job = { runId: run!.id, ownerId: userId, workspaceId, agentId: run!.agentId! };
  expect(await callPlatformTool(owner, job, "tables_create", { name: "Leads" })).toEqual({ ok: false, error: HELD });
});

test("a tool's sign-in finished while held answers the sentence and can be finished once released", async () => {
  const owner = await setup();
  const state = "a-flow-of-a-held-workspace";
  await owner.db.insert(toolsTable).values({
    id: "tool_oauth",
    workspaceId: owner.workspaceId,
    ownerId: owner.ownerId,
    name: "Mail",
    kind: "http",
    url: "https://example.com/mcp",
    transport: "streamable-http",
    auth: "oauth",
    oauthStateHash: stateHash(state),
    oauthSealed: owner.secrets.seal(
      JSON.stringify({ issuers: {}, pending: { state, userId: owner.ownerId, expiresAt: Date.now() + 60_000 } }),
      oauthAad("tool_oauth"),
    ),
  });
  await hold(owner);
  const answered = await handleToolOAuthCallback(
    new Request(`https://dispand.test/oauth/callback?state=${state}&code=c`, { headers: { cookie: owner.headers.get("cookie")! } }),
    owner,
  );
  expect([answered.status, await answered.text()]).toEqual([403, HELD]);
  expect(await owner.db.select({ hash: toolsTable.oauthStateHash }).from(toolsTable)).toEqual([{ hash: stateHash(state) }]);
});

/** Pat's private webhook trigger, and what sends to it, its URL had before any hold. */
async function privateHook(s: PrivateMail) {
  const { id } = await s.make(s.pat, s.CONFIGS.webhook, { access: "private" });
  const { path } = await call(router.triggers.replaceUrl, { id }, { context: s.pat });
  const send = async (key: string) => {
    const body = JSON.stringify({ key });
    const delivery = { body, raw: Buffer.from(body), signatures: {} as never, bytes: body.length, contentType: "application/json", key };
    return (await receiveDelivery(s.db, s.owner.secrets, { secret: path.replace("/hooks/", ""), ...delivery }, s.time.now())).result;
  };
  return { id, send };
}

test("a delivery kept while a private trigger's workspace was held, then the trigger opened before its replay, starts nothing as the workspace's", async () => {
  const s = await privateMail();
  const { id, send } = await privateHook(s);
  await setHeld(s.owner, true);
  expect(await send("kept")).toBe("stored");
  await setHeld(s.owner, false);
  await s.update(s.pat, id, { access: "workspace" });
  await replayDeliveries(s.db);
  // Gone with what else the trigger took while private: only its key stays, for its sender's repeats.
  expect(await s.itemsOf(id)).toEqual({ "key:kept": "baseline" });
  expect(await s.db.select().from(heldDeliveries)).toEqual([]);
  expect(await send("kept")).toBe("duplicate");
  s.time.add(10 * 60_000);
  await s.scheduler.tick();
  expect(await s.jobsOf(id)).toEqual([]);
});

test("a private trigger deleted: the Audit's row of a delivery replayed after its workspace's hold stays its owner's, as one that came at once", async () => {
  const s = await privateMail();
  // A manager, who reads the Audit, as Mia does.
  await s.db.update(workspaceMembers).set({ role: "manager" }).where(eq(workspaceMembers.userId, "pat"));
  const { id, send } = await privateHook(s);
  expect(await send("at-once")).toBe("stored");
  await setHeld(s.owner, true);
  expect(await send("kept")).toBe("stored");
  await setHeld(s.owner, false);
  await replayDeliveries(s.db);
  expect(await s.itemsOf(id)).toEqual({ "key:at-once": "deferred", "key:kept": "deferred" });
  await call(router.triggers.delete, { id }, { context: s.pat });
  const rows = async (context: PrivateMail["pat"]) => (await call(router.audit.list, { action: "webhook.received" }, { context })).rows.length;
  expect([await rows(s.mia), await rows(s.pat)]).toEqual([0, 2]);
});
