import { call, isProcedure, ORPCError } from "@orpc/server";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import { permissionsOf } from "../agents/test-support.ts";
import { storedToken } from "../connector/grants.ts";
import { memoryRateLimits } from "../connector/limits.ts";
import { type ConnectorApp, handleConnectorMcp } from "../connector/mcp.ts";
import {
  agentConsults,
  agents,
  artifacts,
  attachments,
  audit,
  connectorGrants,
  events,
  harnesses,
  messages,
  oauthAccessToken,
  oauthClient,
  oauthRefreshToken,
  pollItems,
  polls,
  questions,
  roots,
  runs,
  stepRuns,
  tools as toolsTable,
  triggers,
  user,
  workspaces,
} from "../db/schema.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { Engine } from "../engine/engine.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import type { PlaceGate } from "../engine/places.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { ALL_TOOLS, callPlatformTool } from "../platform/call.ts";
import { askedName, exposedName } from "../platform/exposed.ts";
import { handleJobFiles } from "../platform/job-files.ts";
import { handleJobToolsMcp } from "../platform/tools-mcp.ts";
import { jobTokenOf } from "../platform/token.ts";
import { manager as managing, member } from "../rpc/context.ts";
import { READS, toolChanges, WRITES } from "../rpc/kinds.ts";
import { router } from "../rpc/router.ts";
import { asCli, harnessIn, jobIdentity, jobStepOf, ownerContext, personContext, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";
import { createMcpConnector } from "../tools/mcp.ts";
import { handleToolOAuthCallback } from "../tools/oauth.ts";
import { stateHash } from "../tools/oauth-store.ts";
import type { PollCaller } from "../tools/poll.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { MAX_HELD_DELIVERIES, MAX_WAITING_DELIVERIES, receiveDelivery } from "../triggers/webhooks.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "./authorize.ts";

// A held workspace (`workspace/gate.ts`): its work waits and is lost nowhere, people and connected apps read it and
// change nothing, and only the organization's owner holds or releases it.

const HELD = "Main workspace is paused for a few minutes. You can read everything, but not change anything.";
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
const hold = (context: Owner) => call(router.organization.holdWorkspace, { workspaceId: context.workspaceId }, { context });
const release = (context: Owner) => call(router.organization.releaseWorkspace, { workspaceId: context.workspaceId }, { context });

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

test("a schedule, a poll, a table change and a webhook delivery that fall due while held start nothing, and each starts once released", async () => {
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
  const delivery = await receiveDelivery(
    db,
    context.secrets,
    {
      secret: path.slice("/hooks/".length),
      body: "{}",
      raw: Buffer.from("{}"),
      signatures: { github: null, stripe: null, hmac: null },
      bytes: 2,
      contentType: "application/json",
      key: "guid-1",
    },
    now,
  );
  // Stored, which its route answers 202 (`apps/web/src/server/webhooks.ts`).
  expect(delivery.result).toBe("stored");
  now = new Date("2026-11-05T10:00:10Z");
  const due = await db.select({ id: triggers.id, at: triggers.nextFireAt }).from(triggers).orderBy(asc(triggers.id));
  for (let i = 0; i < 3; i++) await tick();
  expect(await started()).toEqual({ schedule: 0, poll: 0, table: 0, webhook: 0 });
  // Due as they were: nothing polled, matched, skipped, refused or moved on.
  expect(polled).toHaveBeenCalledTimes(1);
  expect(await db.select({ id: triggers.id, at: triggers.nextFireAt }).from(triggers).orderBy(asc(triggers.id))).toEqual(due);
  expect((await db.select({ status: polls.status }).from(polls)).map((p) => p.status)).toEqual(["baseline"]);
  expect((await db.select({ at: events.processedAt }).from(events).where(eq(events.tableId, table.id))).map((e) => e.at)).toEqual([null]);
  expect(await db.select({ status: pollItems.status }).from(pollItems).where(eq(pollItems.triggerId, ids.webhook))).toEqual([{ status: "deferred" }]);
  expect(await db.select().from(audit).where(eq(audit.action, "job.skipped"))).toEqual([]);

  await release(context);
  for (let i = 0; i < 3; i++) await tick();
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

test("a workflow run stops before its next step while held, and goes on once released, whatever process ticks then", async () => {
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
  expect(adapter.starts).toHaveLength(1);

  await hold(context);
  // The turn under way ends: its step is done, and the next isn't started.
  await engine.onHarnessEvent((await stepOf("n_a")).sessionId!, { type: "result", text: "Done." }, { runnerId, seq: 1 });
  await engine.idle();
  await inScope(SYSTEM, () => new Scheduler(db, engine).tick());
  await engine.idle();
  expect((await stepOf("n_a")).status).toBe("succeeded");
  expect(await stepOf("n_b")).toMatchObject({ status: "pending", working: false, pendingAction: { kind: "start" } });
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
  await vi.waitFor(() => expect(later.starts).toHaveLength(1));
  expect(await stepOf("n_b")).toMatchObject({ status: "running", working: true, pendingAction: null });
  // Handed on for a minute, then the release is forgotten; its step is started once.
  const releasedAt = async () => (await db.select({ at: workspaces.releasedAt }).from(workspaces))[0]!.at;
  expect(await releasedAt()).not.toBeNull();
  await tick(new Date(Date.now() + 61_000));
  expect(await releasedAt()).toBeNull();
  expect(later.starts).toHaveLength(1);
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

  // Asked twice, it is held once.
  expect([await hold(owner), await hold(owner)]).toEqual([{ held: true }, { held: true }]);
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

/** Every procedure of the router, by its path. */
function procedures(at: object, path = ""): { path: string; procedure: { "~orpc": { middlewares: unknown[] } } }[] {
  return Object.entries(at).flatMap(([key, value]) =>
    isProcedure(value)
      ? [{ path: `${path}${key}`, procedure: value as never }]
      : typeof value === "object"
        ? procedures(value as object, `${path}${key}.`)
        : [],
  );
}

test("while held, every procedure that changes the workspace refuses with the sentence and changes nothing, and none that reads does", async () => {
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
  // A conversation of the owner's, to share.
  const { agent } = await agentIn(owner);
  const { triggerId } = await call(router.agents.chat, { agentId: agent.id }, { context: owner });
  const { runId: chatId } = await call(router.jobs.start, { triggerId }, { context: owner });
  const scope = { organizationId, workspaceId };
  const { token } = await call(router.workspace.invite, { ...scope, email: "grace@example.com", role: "member" }, { context: owner });
  const { token: own } = await call(router.workspace.invite, { ...scope, email: "ada@example.com", role: "member" }, { context: owner });
  // Those that find the workspaces they change themselves: an input that reaches this one.
  const inputs: Record<string, unknown> = {
    "runs.share": { runId: chatId, version: 0 },
    "runs.unshare": { runId: chatId, version: 0 },
    "runs.acknowledge": { runId },
    "workspace.invite": { ...scope, email: "eve@example.com", role: "member" },
    "workspace.acceptInvitation": { token: own },
    "workspace.registerInvitation": { token, email: "grace@example.com", name: "Grace", password: "a long password" },
    "workspace.revokeInvitation": { ...scope, id: "inv_nobody" },
    "workspace.removePerson": { ...scope, userId: "user_bo" },
    "organization.deleteWorkspace": { workspaceId, name: "Main workspace" },
    "organization.assign": { workspaceId, userId: "user_bo", role: "manager" },
    "organization.unassign": { workspaceId, userId: "user_bo" },
    "organization.invite": {
      email: "eve@example.com",
      workspaces: [
        { workspaceId: "ws_b", role: "member" },
        { workspaceId, role: "member" },
      ],
    },
    "organization.removeMember": { userId: "user_bo" },
    "organization.archiveMember": { userId: "user_bo" },
    "organization.transferOwnership": { userId: "user_bo" },
    "artifacts.setConsent": { id: "art_1", given: true },
  };
  const all = procedures(router);
  const writes = all.filter((p) => WRITES.includes(p.path));
  // Any other is refused at `member`, before its input is read.
  expect(
    writes
      .filter((p) => !p.procedure["~orpc"].middlewares.some((m) => m === member || m === managing))
      .map((p) => p.path)
      .sort(),
  ).toEqual(Object.keys(inputs).sort());
  await hold(owner);
  const rows = async () => (await db.select({ id: audit.id }).from(audit)).length;
  const before = await rows();
  const said = async (path: string, procedure: unknown, input: unknown) =>
    Promise.resolve(call(procedure as never, input as never, { context: { ...owner, resHeaders: new Headers() } })).then(
      () => `${path}: went through`,
      (e: unknown) => (e instanceof ORPCError && e.code === "FORBIDDEN" ? e.message : `${path}: ${String(e)}`),
    );
  const answers = [];
  for (const { path, procedure } of writes) answers.push(await said(path, procedure, inputs[path] ?? {}));
  expect(answers.filter((a) => a !== HELD)).toEqual([]);
  expect(await rows()).toBe(before);
  expect(await db.select({ id: user.id }).from(user).where(eq(user.email, "grace@example.com"))).toEqual([]);
  const readings = [];
  for (const { path, procedure } of all.filter((p) => READS.includes(p.path))) readings.push([path, await said(path, procedure, {})]);
  expect(readings.filter(([, a]) => a === HELD)).toEqual([]);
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

test("a Job running when the hold starts makes its tool calls, sends its reply once its person allows it, uploads its files and finishes; a new start waits until release", async () => {
  const s = await mailDesk();
  const { context, db, agent } = s;
  const { id } = await call(router.triggers.create, { agentId: agent.id, name: "Hook", instructions: "Reply.", config: { kind: "webhook" } }, { context });
  const { path } = await call(router.triggers.replaceUrl, { id }, { context });
  const deliver = (key: string) =>
    receiveDelivery(db, context.secrets, {
      secret: path.slice("/hooks/".length),
      body: "{}",
      raw: Buffer.from("{}"),
      signatures: { github: null, stripe: null, hmac: null },
      bytes: 2,
      contentType: "application/json",
      key,
    });
  await deliver("first");
  await s.tick();
  const [run] = await db.select().from(runs).where(eq(runs.triggerId, id));
  const job = { runId: run!.id, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: agent.id };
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

  const table = await call(router.tables.create, { name: "Leads" }, { context });
  await hold(context);
  // Dispand's own tools, a change and a read.
  expect(await callPlatformTool(context, job, "rows_create", { tableId: table.id, values: {} })).toMatchObject({ ok: true });
  expect(await callPlatformTool(context, job, "questions_list", {})).toMatchObject({ ok: true });
  // Its reply, which its person allows first.
  const [action] = ((await mcp("tools/list", {})) as { tools: { name: string }[] }).tools;
  const reply = { text: "On it." };
  const asked = await s.ask(job.runId, { kind: "permission", toolName: askedName(action!.name), input: reply, canAlwaysAllow: false });
  await call(router.questions.answer, { questionId: asked.id, answer: { kind: "permission", decision: "allow" } }, { context });
  await s.engine.idle();
  expect(s.adapter.answers.map(([, questionId]) => questionId)).toEqual([asked.runnerQuestionId]);
  expect(await mcp("tools/call", { name: action!.name, arguments: reply })).toMatchObject({ content: [{ text: "sent" }] });
  expect(s.replies).toEqual([reply]);
  // Its runner tools' files.
  const file = await handleJobFiles(asJob("/mcp/job/files", { files: [{ name: "a.txt", base64: "eA==" }] }), context);
  expect(file.status).toBe(200);
  expect(await db.select({ jobId: attachments.jobId }).from(attachments)).toEqual([{ jobId: job.runId }]);
  await s.emit(job.runId, { type: "result", text: "Replied." });
  expect(await s.statusOf(job.runId)).toBe("succeeded");

  await deliver("second");
  await s.tick();
  expect(s.adapter.starts).toHaveLength(1);
  await release(context);
  await s.tick();
  await s.tick();
  expect(s.adapter.starts).toHaveLength(2);
});

test("a running Job's consult waits while held, and its consulted Job starts once released", async () => {
  const s = await mailDesk();
  const { context, db } = s;
  await db.update(harnesses).set({ maxWorking: 2 }).where(eq(harnesses.id, s.harness.id));
  const expert = await call(router.agents.create, { name: "Expert", harnessId: s.harness.id, systemPrompt: "" }, { context });
  await db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, s.agent.id));
  await db.insert(agentConsults).values({ agentId: s.agent.id, consultedId: expert.id });
  const runId = await s.start();
  await hold(context);
  const { id } = await s.ask(runId, { kind: "consult", agentId: expert.id, question: "What is it?" });
  await s.tick();
  const consult = async () => (await db.select().from(questions).where(eq(questions.id, id)))[0]!;
  expect(await consult()).toMatchObject({ status: "pending", consultRunId: null });
  expect(s.adapter.starts).toHaveLength(1);
  await release(context);
  await s.tick();
  await s.tick();
  expect((await consult()).consultRunId).not.toBeNull();
  expect(s.adapter.starts).toHaveLength(2);
});

test("while held, a running Job's Approval is answered once or for this Job, never for every later one", async () => {
  const s = await mailDesk();
  const { context, db, agent } = s;
  const runId = await s.start();
  const [mail] = await db.select().from(toolsTable).where(eq(toolsTable.name, "Mail"));
  const toolName = askedName(exposedName(mail!, "send_reply"));
  const asks = (text: string) => s.ask(runId, { kind: "permission", toolName, input: { text }, canAlwaysAllow: false });
  const once = await asks("One.");
  const forJob = await asks("Two.");
  // Offered for good, so only the hold refuses it.
  expect(forJob.remember?.scopes).toEqual(["run", "always"]);
  const before = await permissionsOf(db, agent.id, mail!.id);
  await hold(context);
  const answer = (questionId: string, given: { decision: "allow" | "deny"; remember?: "run" | "always" }) =>
    call(router.questions.answer, { questionId, answer: { kind: "permission", ...given } }, { context });
  for (const decision of ["allow", "deny"] as const) await expect(answer(forJob.id, { decision, remember: "always" })).rejects.toMatchObject(heldError);
  expect(await permissionsOf(db, agent.id, mail!.id)).toEqual(before);
  expect(await db.select({ status: questions.status }).from(questions).where(eq(questions.id, forJob.id))).toEqual([{ status: "pending" }]);
  await answer(once.id, { decision: "allow" });
  await answer(forJob.id, { decision: "allow", remember: "run" });
  await s.engine.idle();
  expect(s.adapter.answers.map(([, id]) => id)).toEqual([once.runnerQuestionId, forJob.runnerQuestionId]);
  expect((await db.select({ remembered: runs.remembered }).from(runs).where(eq(runs.id, runId)))[0]!.remembered.allow).toHaveLength(1);
  expect(await permissionsOf(db, agent.id, mail!.id)).toEqual(before);
});

test("while held, an answer takes the next free place before any new start, which gets none", async () => {
  const s = await mailDesk();
  const { context, db } = s;
  await db.update(harnesses).set({ maxWorking: 1 }).where(eq(harnesses.id, s.harness.id));
  const asking = await s.start();
  const q = await s.ask(asking, WHICH);
  // Its place went to another Job while it waits, and a third one queues.
  const working = await s.start();
  const queued = await s.start();
  await hold(context);
  await call(router.questions.answer, { questionId: q.id, answer: A }, { context });
  await s.engine.idle();
  expect(s.adapter.answers).toEqual([]);
  await s.emit(working, { type: "result", text: "Done." });
  expect(s.adapter.answers.map(([, id]) => id)).toEqual([q.runnerQuestionId]);
  await s.emit(asking, { type: "result", text: "Done." });
  await s.tick();
  expect([await s.statusOf(working), await s.statusOf(asking)]).toEqual(["succeeded", "succeeded"]);
  expect(await jobStepOf(db, queued)).toMatchObject({ status: "pending", working: false });
  expect(s.adapter.starts).toHaveLength(2);
  await release(context);
  await s.tick();
  expect(s.adapter.starts).toHaveLength(3);
});

test("while held, an answer its runner missed goes again once the runner is back", async () => {
  const s = await mailDesk();
  const { context } = s;
  const runId = await s.start();
  const q = await s.ask(runId, WHICH);
  await hold(context);
  s.adapter.online = false;
  await call(router.questions.answer, { questionId: q.id, answer: A }, { context });
  await s.engine.idle();
  expect(s.adapter.answers).toHaveLength(1);
  s.adapter.online = true;
  await s.engine.reconcile(s.runnerId, [(await jobStepOf(s.db, runId)).sessionId!]);
  await s.engine.idle();
  expect(s.adapter.answers).toHaveLength(2);
  expect((await s.db.select({ at: questions.deliveredAt }).from(questions).where(eq(questions.id, q.id)))[0]!.at).not.toBeNull();
});

test("while held, a paused root's Approval is answered while a Job of it runs; an Approval no session waits on is refused and stays", async () => {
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
  await answer("q_root");
  expect(await db.select({ state: roots.state }).from(roots).where(eq(roots.id, run!.rootId!))).toEqual([{ state: "going" }]);
  await expect(answer("q_step")).rejects.toMatchObject(heldError);
  expect(await db.select({ status: questions.status }).from(questions).where(eq(questions.id, "q_step"))).toEqual([{ status: "pending" }]);
  await release(context);
  await answer("q_step");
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
    if (held) await hold(context);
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
    await s.engine.deliver(step.id);
    await s.engine.idle();
    expect(s.adapter.answers).toEqual([[step.sessionId, q.runnerQuestionId, A]]);
    expect(adapter.answers).toEqual([]);
  },
);

test("while held, a running Job is stopped by whoever may stop it, and by nobody else", async () => {
  const s = await mailDesk();
  const { context } = s;
  const [first, second] = [await s.start(), await s.start()];
  const manager = naming(await personContext(context, "user_mo", "manager"), context);
  const plain = naming(await personContext(context, "user_bo", "member"), context);
  await hold(context);
  await expect(call(router.runs.stop, { runId: first }, { context: plain })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await call(router.runs.stop, { runId: first }, { context: manager });
  await call(router.runs.stop, { runId: second }, { context });
  expect([await s.statusOf(first), await s.statusOf(second)]).toEqual(["failed", "failed"]);
});

test("while held, a trigger keeps ten minutes of deliveries waiting; its usual limit is back once released", async () => {
  const s = await mailDesk();
  const { context, db, agent } = s;
  const { id } = await call(router.triggers.create, { agentId: agent.id, name: "Hook", instructions: "Go.", config: { kind: "webhook" } }, { context });
  const { path } = await call(router.triggers.replaceUrl, { id }, { context });
  const deliver = async () =>
    (
      await receiveDelivery(db, context.secrets, {
        secret: path.slice("/hooks/".length),
        body: "{}",
        raw: Buffer.from("{}"),
        signatures: { github: null, stripe: null, hmac: null },
        bytes: 2,
        contentType: "application/json",
        key: null,
      })
    ).result;
  await hold(context);
  const results = [];
  for (let i = 0; i < 130; i++) results.push(await deliver());
  expect(results.filter((r) => r !== "stored")).toEqual([]);
  // The rest of the ten minutes at once, but one.
  const waiting = Array.from({ length: MAX_HELD_DELIVERIES - 131 }, (_, i) => ({
    id: `item_${i}`,
    ownerId: context.ownerId,
    triggerId: id,
    itemId: `new:${i}`,
    content: "{}",
    firstSeen: new Date(),
    status: "deferred" as const,
  }));
  await db.insert(pollItems).values(waiting);
  expect([await deliver(), await deliver()]).toEqual(["stored", "full"]);
  await release(context);
  expect(await deliver()).toBe("full");
  await db.delete(pollItems).where(sql`${pollItems.id} not in (select id from ${pollItems} order by id limit ${MAX_WAITING_DELIVERIES - 1})`);
  expect([await deliver(), await deliver()]).toEqual(["stored", "full"]);
});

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
  // Every tool it lists is a platform tool, classed as such, or one of the connector's own.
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
  expect(await tool("tables_create", { conversation, name: "Leads" })).toEqual({ isError: true, text: HELD });
  expect(toolChanges({ name: "answer_status" })).toBe(false);
  expect((await tool("answer_status", { conversation, approval: "q_none" })).text).toContain("Not found");
  // Showing a Job writes a card in the conversation.
  expect(await tool("jobs_show", { conversation, id: "run_none" })).toEqual({ isError: true, text: HELD });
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
  } as never);
  await hold(owner);
  const answered = await handleToolOAuthCallback(
    new Request(`https://dispand.test/oauth/callback?state=${state}&code=c`, { headers: { cookie: owner.headers.get("cookie")! } }),
    owner,
  );
  expect([answered.status, await answered.text()]).toEqual([403, HELD]);
  expect(await owner.db.select({ hash: toolsTable.oauthStateHash }).from(toolsTable)).toEqual([{ hash: stateHash(state) }]);
});
