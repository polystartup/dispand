import { call } from "@orpc/server";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import {
  agentConsults,
  agents,
  audit,
  harnesses,
  pollItems,
  polls,
  questions,
  runs,
  schedules,
  spending,
  tools as toolsTable,
  triggers,
  user,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { inScope, SYSTEM } from "../db/scope.ts";
import { Engine } from "../engine/engine.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { asCli, jobIdentity, jobStepOf, ownerContext, personContext, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";
import { MAX_HELD_POLL_ITEMS, MAX_WAITING_DELIVERIES, receiveDelivery } from "../triggers/webhooks.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "./authorize.ts";
import { MAX_COUNTED, waitingCounted } from "./automations.ts";

// The automations hold (`workspace/automations.ts`): what nobody starts waits and is lost nowhere, everything a person does goes on.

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
const hold = (context: Owner) => call(router.workspace.holdAutomations, undefined, { context });
const release = (context: Owner) => call(router.workspace.releaseAutomations, undefined, { context });
const holdAll = (context: Owner) => call(router.organization.holdWorkspace, { workspaceId: context.workspaceId }, { context });
const releaseAll = (context: Owner) => call(router.organization.releaseWorkspace, { workspaceId: context.workspaceId }, { context });
const banner = (context: Owner) => call(router.workspace.held, undefined, { context });

/** A workspace at 09:10, its clock the test's, whose agent has a trigger of each kind that starts by itself; its polls have read their baseline. */
async function desk({ rateCap = 60, pageSize = 0 }: { rateCap?: number; pageSize?: number } = {}) {
  const at = { now: new Date("2026-11-05T09:05:00Z") };
  const base = await ownerContext();
  const { db } = base;
  const adapter = new FakeAdapter();
  const engine = new Engine(db, adapter);
  onTestFinished(() => engine.stop());
  const context = { ...naming(base, base), engine, now: () => at.now };
  const mailbox = [{ id: "m1" }];
  const calls: Record<string, unknown>[] = [];
  // What the service's page tokens begin with: changed, it refuses those it gave before.
  const tokens = { prefix: "" };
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
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "acceptEdits" }, { context }));
  await db.update(harnesses).set({ maxWorking: 50 }).where(eq(harnesses.id, harness.id));
  const agent = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"], dataTables: "all", toolIds: ["tool_mail"] },
    { context },
  );
  const table = await call(router.tables.create, { name: "Leads" }, { context });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  const made = async (name: string, config: unknown) =>
    (await call(router.triggers.create, { agentId: agent.id, name, instructions: "Go.", concurrency: "parallel", rateCap, config } as never, { context })).id;
  const poll = { kind: "poll", toolId: "tool_mail", action: "list", arguments: {}, interval: 60, itemsPath: "items", idPath: "id" };
  const ids = {
    schedule: await made("Hourly", { kind: "schedule", cron: "0 * * * *", timezone: "UTC" }),
    poll: await made("Mail triage", pageSize ? { ...poll, continuation: { path: "next", argument: "page" } } : poll),
    table: await made("Leads", { kind: "primitive", tableId: table.id, operations: ["created"] }),
    webhook: await made("Hook", { kind: "webhook" }),
  };
  const def: WorkflowDef = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [{ id: "n_a", key: "first", type: "agent", name: "first", agentId: agent.id, prompt: "Write." }],
    edges: [{ from: "n_go", to: "n_a" }],
  };
  const workflow = await call(router.workflows.create, { name: "Digest" }, { context });
  await call(router.workflows.update, { id: workflow.id, name: "Digest", def }, { context });
  await db.insert(schedules).values({
    workflowId: workflow.id,
    ownerId: context.ownerId,
    cron: "0 * * * *",
    timezone: "UTC",
    nextFireAt: new Date("2026-11-05T10:00:00Z"),
    lastCheckedAt: at.now,
  });
  const { path } = await call(router.triggers.replaceUrl, { id: ids.webhook }, { context });
  const deliver = async () =>
    (
      await receiveDelivery(
        db,
        context.secrets,
        {
          secret: path.slice("/hooks/".length),
          body: "{}",
          raw: Buffer.from("{}"),
          signatures: { github: null, stripe: null, hmac: null },
          bytes: 2,
          contentType: "application/json",
          key: null,
        },
        at.now,
      )
    ).result;
  const scheduler = new Scheduler(db, engine, {
    now: () => at.now,
    polls: {
      call: async (_tool, _action, args) => {
        calls.push(args);
        const page = args.page as string | undefined;
        if (page && !page.startsWith(tokens.prefix)) return { ok: false, error: "The page token expired." };
        const from = Number(page?.slice(tokens.prefix.length) ?? 0);
        const to = pageSize ? from + pageSize : mailbox.length;
        return { ok: true, data: { items: mailbox.slice(from, to), next: to < mailbox.length ? `${tokens.prefix}${to}` : null }, hasMore: false };
      },
    },
  });
  /** `times` ticks, a quarter of a minute apart, from `time`. */
  const tick = async (time?: string, times = 1) => {
    if (time) at.now = new Date(time);
    for (let i = 0; i < times; i++) {
      await inScope(SYSTEM, () => scheduler.tick());
      await engine.idle();
      at.now = new Date(at.now.getTime() + 15_000);
    }
  };
  /** How many Jobs, or runs, each automation started. */
  const started = async () => {
    const found = await db.select({ triggerId: runs.triggerId, workflowId: runs.workflowId }).from(runs);
    const n = (id: string) => found.filter((r) => r.triggerId === id || r.workflowId === id).length;
    return { schedule: n(ids.schedule), poll: n(ids.poll), table: n(ids.table), webhook: n(ids.webhook), workflow: n(workflow.id) };
  };
  const itemsOf = (triggerId: string) => db.select().from(pollItems).where(eq(pollItems.triggerId, triggerId)).orderBy(asc(pollItems.firstSeen));
  await tick("2026-11-05T09:10:00Z");
  return { at, context, db, adapter, engine, runnerId, harness, agent, table, workflow, ids, mailbox, calls, tokens, deliver, tick, started, itemsOf };
}

const NONE = { schedule: 0, poll: 0, table: 0, webhook: 0, workflow: 0 };
const ONE = { schedule: 1, poll: 1, table: 1, webhook: 1, workflow: 1 };

test("on hold, nothing starts by itself, polls are read, and all that came starts once released: a schedule once, for its latest time", async () => {
  const s = await desk();
  const { context, db, ids } = s;
  expect(await s.started()).toEqual(NONE);
  // A change written just before the hold: its event isn't matched yet.
  await call(router.rows.create, { tableId: s.table.id, values: {} }, { context });
  await hold(context);
  s.mailbox.push({ id: "m2" });
  expect(await s.deliver()).toBe("stored");
  await s.tick("2026-11-05T10:00:10Z", 3);
  await s.tick("2026-11-05T12:00:10Z", 3);
  expect(await s.started()).toEqual(NONE);
  // The mail that came is recorded, and waits with no budget holding it.
  expect(await s.itemsOf(ids.poll)).toMatchObject([
    { itemId: "m1", status: "baseline" },
    { itemId: "m2", status: "deferred", heldBy: null, message: null },
  ]);
  expect((await banner(context)).waiting).toEqual({ count: 5, more: false, atLeast: false, oldest: expect.any(Date), stoppedPolls: [] });
  const waits = await call(router.spending.waits, { subject: { scope: "automations" } }, { context });
  expect(waits.items.map((i) => [i.name, i.pollItems, i.tableChanges, i.pollItemIds]).sort()).toEqual([
    ["Hook", 1, 0, []],
    ["Leads", 0, 1, []],
    ["Mail triage", 1, 0, []],
  ]);
  // The first time each missed: since when it waits.
  const ten = new Date("2026-11-05T10:00:00Z");
  expect(waits.schedules!.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { id: s.workflow.id, name: "Digest", since: ten },
    { id: ids.schedule, name: "Hourly", since: ten },
  ]);

  expect(await release(context)).toEqual({ held: false });
  await s.tick("2026-11-05T12:30:00Z", 3);
  expect(await s.started()).toEqual(ONE);
  const [job] = await db.select({ trigger: runs.trigger }).from(runs).where(eq(runs.triggerId, ids.schedule));
  expect(job!.trigger).toMatchObject({ type: "schedule", scheduledFor: "2026-11-05T12:00:00.000Z" });
  expect(await db.select().from(audit).where(eq(audit.action, "job.skipped"))).toEqual([]);
});

test("on hold, a chat, a Job from a button and a consult run, and people change what they like", async () => {
  const s = await desk();
  const { context, db, agent, adapter } = s;
  const expert = await call(router.agents.create, { name: "Expert", harnessId: s.harness.id, systemPrompt: "" }, { context });
  await db.update(agents).set({ consultMode: "whitelist" }).where(eq(agents.id, agent.id));
  await db.insert(agentConsults).values({ agentId: agent.id, consultedId: expert.id });
  await hold(context);
  const button = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context });
  const { triggerId } = await call(router.agents.chat, { agentId: agent.id }, { context });
  await call(router.jobs.start, { triggerId }, { context });
  await s.engine.idle();
  expect(adapter.starts).toHaveLength(2);
  await s.engine.onHarnessEvent(
    (await jobStepOf(db, runId)).sessionId!,
    { type: "question", questionId: "rq_1", payload: { kind: "consult", agentId: expert.id, question: "What is it?" } },
    { runnerId: s.runnerId, seq: 1 },
  );
  await s.engine.idle();
  expect(adapter.starts).toHaveLength(3);
  // A member's change too: nothing people do is refused.
  const plain = naming(await personContext(context, "user_bo", "member"), context);
  expect(await call(router.tables.create, { name: "More" }, { context: plain })).toMatchObject({ name: "More" });
  await s.tick("2026-11-05T10:00:10Z");
  expect(await s.started()).toEqual(NONE);
});

test("released, what waited starts within the hourly cap, and the rest later", async () => {
  const s = await desk({ rateCap: 1 });
  await hold(s.context);
  s.mailbox.push({ id: "m2" }, { id: "m3" });
  for (let i = 0; i < 2; i++) {
    await s.deliver();
    await call(router.rows.create, { tableId: s.table.id, values: {} }, { context: s.context });
  }
  await s.tick("2026-11-05T09:20:00Z", 2);
  await release(s.context);
  await s.tick("2026-11-05T09:21:00Z", 3);
  expect(await s.started()).toEqual({ ...NONE, poll: 1, table: 1, webhook: 1 });
  await s.tick("2026-11-05T10:30:00Z", 3);
  expect(await s.started()).toEqual({ poll: 2, table: 2, webhook: 2, schedule: 1, workflow: 1 });
});

test("a poll with 1,000 items waiting stops reading, its cursor kept, and reads on from there once released", async () => {
  const s = await desk({ pageSize: 400, rateCap: 1 });
  const { context, db, ids } = s;
  await hold(context);
  s.mailbox.push(...Array.from({ length: 1600 }, (_, i) => ({ id: `new_${i}` })));
  s.calls.length = 0;
  const row = async () =>
    (
      await db
        .select({ cursor: triggers.pollCursor, checked: triggers.lastCheckedAt, next: triggers.nextFireAt })
        .from(triggers)
        .where(eq(triggers.id, ids.poll))
    )[0]!;
  const waiting = async () => (await s.itemsOf(ids.poll)).filter((i) => i.status === "deferred").length;
  await s.tick("2026-11-05T09:20:00Z");
  // The page that passed the bound is kept whole: nothing read is dropped.
  expect(s.calls).toEqual([{}, { page: "400" }, { page: "800" }]);
  expect(await waiting()).toBe(1199);
  expect(await waiting()).toBeGreaterThanOrEqual(MAX_HELD_POLL_ITEMS);
  const stopped = await row();
  expect(stopped.cursor).toMatchObject({ token: "1200" });
  await s.tick("2026-11-05T11:00:00Z", 3);
  expect(s.calls).toHaveLength(3);
  expect(await row()).toEqual(stopped);
  expect(await db.select().from(polls).where(eq(polls.triggerId, ids.poll))).toHaveLength(2);
  expect((await banner(context)).waiting).toMatchObject({ stoppedPolls: ["Mail triage"] });

  await release(context);
  await s.tick();
  expect(s.calls.slice(3)).toEqual([{ page: "1200" }, { page: "1600" }]);
  expect((await s.itemsOf(ids.poll)).length).toBe(1601);
  expect((await row()).cursor).toBeNull();
});

test("a poll whose service refuses the page token kept through a long hold reads its walk again from the first page, and loses nothing", async () => {
  const s = await desk({ pageSize: 400, rateCap: 1 });
  const { context, db, ids } = s;
  await hold(context);
  s.mailbox.push(...Array.from({ length: 1600 }, (_, i) => ({ id: `new_${i}` })));
  await s.tick("2026-11-05T09:20:00Z");
  const cursor = async () => (await db.select({ cursor: triggers.pollCursor }).from(triggers).where(eq(triggers.id, ids.poll)))[0]!.cursor;
  const stopped = (await cursor())!;
  expect(stopped.token).toBe("1200");
  s.tokens.prefix = "week2:";
  s.mailbox.push({ id: "late" });
  s.calls.length = 0;

  await release(context);
  await s.tick("2026-11-12T09:20:00Z");
  expect(s.calls).toEqual([{ page: "1200" }]);
  expect(await cursor()).toEqual({ ...stopped, token: null });
  await s.tick("2026-11-12T09:22:00Z");
  expect(s.calls.slice(1)).toEqual([{}, { page: "week2:400" }, { page: "week2:800" }, { page: "week2:1200" }, { page: "week2:1600" }]);
  expect(await cursor()).toBeNull();
  const seen = async () => (await s.itemsOf(ids.poll)).map((i) => i.itemId).sort();
  expect(await seen()).toEqual(s.mailbox.map((m) => m.id).sort());
  s.mailbox.push({ id: "later" });
  await s.tick("2026-11-12T09:24:00Z");
  expect(await seen()).toEqual(s.mailbox.map((m) => m.id).sort());
});

test("on hold, a webhook trigger keeps its usual 100 deliveries waiting", async () => {
  const s = await desk();
  await hold(s.context);
  await s.db.insert(pollItems).values(
    Array.from({ length: MAX_WAITING_DELIVERIES - 1 }, (_, i) => ({
      id: `item_${i}`,
      ownerId: s.context.ownerId,
      triggerId: s.ids.webhook,
      itemId: `new:${i}`,
      content: "{}",
      firstSeen: s.at.now,
      status: "deferred" as const,
    })),
  );
  expect([await s.deliver(), await s.deliver()]).toEqual(["stored", "full"]);
});

test("the workspace's own hold and the automations' end apart: neither one's release ends the other or starts what the other holds", async () => {
  const s = await desk();
  const { context, db } = s;
  const row = async () => (await db.select().from(workspaces).where(eq(workspaces.id, context.workspaceId)))[0]!;
  await hold(context);
  await s.deliver();
  await holdAll(context);
  // Refused, as any change is meanwhile; and were they released all the same, nothing would start.
  for (const change of [release, hold]) await expect(change(context)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "workspace.held" } });
  expect((await row()).automationsHeldAt).not.toBeNull();
  const { automationsHeldAt, automationsHeldBy } = await row();
  await db.update(workspaces).set({ automationsHeldAt: null, automationsHeldBy: null, releasedAt: s.at.now });
  await s.tick("2026-11-05T10:00:10Z", 3);
  expect(await s.started()).toEqual(NONE);
  // Nor is that release taken as handed on: the workspace's own hold is still on.
  expect((await row()).releasedAt).not.toBeNull();
  await db.update(workspaces).set({ automationsHeldAt, automationsHeldBy, releasedAt: null });

  await releaseAll(context);
  expect(await row()).toMatchObject({ heldAt: null, automationsHeldAt, automationsHeldBy: context.ownerId });
  expect(await banner(context)).toMatchObject({ held: false, automationsHeldAt });
  await s.tick("2026-11-05T11:00:10Z", 3);
  expect(await s.started()).toEqual(NONE);
  await release(context);
  await s.tick("2026-11-05T11:10:00Z", 3);
  expect(await s.started()).toEqual({ ...ONE, poll: 0, table: 0 });
});

test("a Job the workspace's own hold kept waiting goes on once it ends, though the automations are on hold", async () => {
  const s = await desk();
  const { context, db, adapter } = s;
  const step = (id: string) => ({ id, key: id, type: "agent" as const, name: id, agentId: s.agent.id, prompt: "Write." });
  const def: WorkflowDef = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [step("n_a"), step("n_b")],
    edges: [
      { from: "n_go", to: "n_a" },
      { from: "n_a", to: "n_b" },
    ],
  };
  const { id } = await call(router.workflows.create, { name: "Note" }, { context });
  await call(router.workflows.update, { id, name: "Note", def }, { context });
  const run = await s.engine.startRun(id);
  await holdAll(context);
  await s.engine.onHarnessEvent(adapter.starts[0]!.start.sessionId, { type: "result", text: "Done." }, { runnerId: s.runnerId, seq: 1 });
  await s.engine.idle();
  expect(adapter.starts).toHaveLength(1);
  await releaseAll(context);
  // Held within the minute its release is handed on.
  await hold(context);
  await s.tick();
  expect(adapter.starts).toHaveLength(2);
  expect((await db.select({ status: runs.status }).from(runs).where(eq(runs.id, run)))[0]!.status).toBe("running");
});

test("only a manager holds and releases them, each once in its Audit, and the other managers get one notice, gone with the release", async () => {
  const base = await ownerContext();
  const owner = naming(base, base);
  const { db, workspaceId, ownerId } = owner;
  const mo = naming(await personContext(owner, "user_mo", "manager"), owner);
  const bo = naming(await personContext(owner, "user_bo", "member"), owner);
  const job = await jobIdentity(owner);
  for (const procedure of [router.workspace.holdAutomations, router.workspace.releaseAutomations])
    for (const context of [bo, { ...mo, job }]) await expect(call(procedure, undefined, { context })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(ALL_TOOLS.filter((t) => t.path?.endsWith("Automations"))).toEqual([]);
  expect(await banner(bo)).toEqual({ held: false, automationsHeldAt: null, automationsHeldBy: null, waiting: null });

  // With no budget either.
  await call(router.spending.setBudget, { scope: "workspace", cents: null }, { context: owner });
  expect([await hold(mo), await hold(owner)]).toEqual([{ held: true }, { held: true }]);
  const [{ name } = { name: "" }] = await db.select({ name: user.name }).from(user).where(eq(user.id, "user_mo"));
  expect(await banner(bo)).toEqual({
    held: false,
    automationsHeldAt: expect.any(Date),
    automationsHeldBy: name,
    waiting: { count: 0, more: false, atLeast: false, oldest: null, stoppedPolls: [] },
  });
  const notices = (context: Owner) => call(router.questions.notices, { status: "all" }, { context });
  expect(await notices(owner)).toMatchObject([
    { status: "pending", notice: { kind: "notice", notice: "automationsHeld" }, heldBy: { name, workspace: "Main workspace" } },
  ]);
  expect((await notices(owner))[0]!.notice).not.toHaveProperty("by");
  expect(await call(router.questions.count, undefined, { context: owner })).toEqual({ count: 1 });
  // Not to who held them, nor to a member.
  for (const context of [mo, bo]) expect(await notices(context)).toEqual([]);

  expect([await release(owner), await release(owner)]).toEqual([{ held: false }, { held: false }]);
  expect(await notices(owner)).toMatchObject([{ status: "answered", answer: { action: "released" }, answeredBy: { you: true } }]);
  expect(
    await db
      .select({ action: audit.action, actor: audit.actor, resourceId: audit.resourceId, details: audit.details })
      .from(audit)
      .where(inArray(audit.action, ["workspace.automationsHeld", "workspace.automationsReleased"]))
      .orderBy(asc(audit.at)),
  ).toEqual([
    { action: "workspace.automationsHeld", actor: { type: "user", userId: "user_mo" }, resourceId: workspaceId, details: {} },
    { action: "workspace.automationsReleased", actor: { type: "user", userId: ownerId }, resourceId: workspaceId, details: {} },
  ]);
  // Held again, another notice; someone who left isn't named.
  await hold(mo);
  expect((await notices(owner)).map((n) => n.status)).toEqual(["pending", "answered"]);
  await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_mo"));
  expect((await banner(owner)).automationsHeldBy).toBeNull();
  expect((await notices(owner))[0]!.heldBy).toEqual({ name: null, workspace: "Main workspace" });
  expect(await db.select().from(questions).where(eq(questions.status, "pending"))).toHaveLength(1);
  expect(await db.select().from(spending).where(eq(spending.scope, "workspace"))).toHaveLength(1);
});

test("what waits counts each change an enabled trigger would start for, and no other", async () => {
  const s = await desk();
  const { context, db } = s;
  const field = await call(router.fields.create, { tableId: s.table.id, name: "Size", type: "number" }, { context });
  const other = await call(router.fields.create, { tableId: s.table.id, name: "Age", type: "number" }, { context });
  const watch = { kind: "primitive" as const, tableId: s.table.id, operations: ["updated" as const], fields: [field.id] };
  await call(router.triggers.create, { agentId: s.agent.id, name: "Sizes", instructions: "Go.", config: watch }, { context });
  await hold(context);
  const row = await call(router.rows.create, { tableId: s.table.id, values: {} }, { context });
  await call(router.rows.update, { id: row.id, values: { [field.id]: 2 } }, { context });
  await call(router.rows.update, { id: row.id, values: { [other.id]: 3 } }, { context });
  await call(router.rows.delete, { ids: [row.id] }, { context });
  const names = async () => {
    const { items } = await call(router.spending.waits, { subject: { scope: "automations" } }, { context });
    return Object.fromEntries(items.map((i) => [i.name, i.tableChanges]));
  };
  expect(await names()).toEqual({ Leads: 1, Sizes: 1 });
  await call(router.triggers.update, { id: s.ids.table, enabled: false }, { context });
  expect(await names()).toEqual({ Sizes: 1 });
  await release(context);
  await s.tick();
  expect(await s.started()).toEqual(NONE);
  expect(
    await db
      .select()
      .from(runs)
      .innerJoin(triggers, and(eq(triggers.id, runs.triggerId), eq(triggers.name, "Sizes"))),
  ).toHaveLength(1);
});

test("another workspace of the organization goes on", async () => {
  const { a, b } = await secondWorkspace(await ownerContext());
  for (const [context, id] of [
    [a, "trigger_a"],
    [b, "trigger_b"],
  ] as const) {
    const { runnerId } = await runnerWithClis(context);
    const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "acceptEdits" }, { context }));
    const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
    await a.db.insert(triggers).values({
      id,
      ownerId: a.ownerId,
      agentId: agent.id,
      kind: "schedule",
      name: "Hourly",
      config: { kind: "schedule", cron: "0 * * * *", timezone: "UTC" },
      enabled: true,
      nextFireAt: new Date("2026-11-05T10:00:00Z"),
      lastCheckedAt: new Date("2026-11-05T09:05:00Z"),
    });
  }
  const engine = new Engine(a.db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  await hold(a);
  expect((await banner(b)).automationsHeldAt).toBeNull();
  await inScope(SYSTEM, () => new Scheduler(a.db, engine, { now: () => new Date("2026-11-05T10:00:10Z") }).tick());
  await engine.idle();
  expect(await a.db.select({ triggerId: runs.triggerId }).from(runs)).toEqual([{ triggerId: "trigger_b" }]);
});

test("a table-change trigger starts nothing for the changes before it was made, turned on or changed", async () => {
  const s = await desk();
  const { context, db } = s;
  const watch = { kind: "primitive" as const, tableId: s.table.id, operations: ["created" as const] };
  const made = async (name: string, config: typeof watch | (Omit<typeof watch, "operations"> & { operations: ["deleted"] })) =>
    (await call(router.triggers.create, { agentId: s.agent.id, name, instructions: "Go.", config }, { context })).id;
  const off = await made("Off", watch);
  await call(router.triggers.update, { id: off, enabled: false }, { context });
  const changed = await made("Changed", { ...watch, operations: ["deleted"] });
  const row = () => call(router.rows.create, { tableId: s.table.id, values: {} }, { context });
  for (let i = 0; i < 5; i++) await row();
  const late = await made("Late", watch);
  await call(router.triggers.update, { id: off, enabled: true }, { context });
  await call(router.triggers.update, { id: changed, config: watch }, { context });
  // Saved with what it watches as it was, it goes on watching from before.
  await call(router.triggers.update, { id: s.ids.table, name: "Leads", config: watch }, { context });
  await hold(context);
  const waits = async () => {
    const { items } = await call(router.spending.waits, { subject: { scope: "automations" } }, { context });
    return Object.fromEntries(items.map((i) => [i.name, i.tableChanges]));
  };
  expect(await waits()).toEqual({ Leads: 5 });
  await release(context);
  await s.tick();
  const jobs = async () =>
    Promise.all([s.ids.table, late, off, changed].map(async (id) => (await db.select({ id: runs.id }).from(runs).where(eq(runs.triggerId, id))).length));
  expect(await jobs()).toEqual([5, 0, 0, 0]);
  // Each one watches what comes after.
  await row();
  await s.tick();
  expect(await jobs()).toEqual([6, 1, 1, 1]);
});

test("changes already waiting for a trigger past its cap stay its own when what it watches is changed", async () => {
  const s = await desk({ rateCap: 1 });
  const { context } = s;
  for (let i = 0; i < 2; i++) await call(router.rows.create, { tableId: s.table.id, values: {} }, { context });
  await s.tick();
  expect((await s.started()).table).toBe(1);
  const config = { kind: "primitive" as const, tableId: s.table.id, operations: ["created" as const, "deleted" as const] };
  await call(router.triggers.update, { id: s.ids.table, config }, { context });
  await hold(context);
  expect((await banner(context)).waiting!.count).toBe(1);
  await release(context);
  await s.tick("2026-11-05T10:30:00Z");
  expect((await s.started()).table).toBe(2);
});

test("a budget changed during the hold makes no schedule look due: one that missed no time isn't counted, and starts nothing", async () => {
  const s = await desk();
  const { context, db } = s;
  // `setBudget` reads the machine's clock: a schedule half a year from it.
  s.at.now = new Date();
  const config = { kind: "schedule" as const, cron: `0 0 1 ${((s.at.now.getUTCMonth() + 6) % 12) + 1} *`, timezone: "UTC" };
  const { id } = await call(router.triggers.create, { agentId: s.agent.id, name: "Yearly", instructions: "Go.", config }, { context });
  await hold(context);
  await call(router.spending.setBudget, { scope: "workspace", cents: 100_000 }, { context });
  s.at.now = new Date(Date.now() + 60_000);
  const [row] = await db.select({ next: triggers.nextFireAt }).from(triggers).where(eq(triggers.id, id));
  expect(row!.next!.getTime()).toBeLessThan(s.at.now.getTime());
  const waits = await call(router.spending.waits, { subject: { scope: "automations" } }, { context });
  expect(waits.schedules!.map((w) => w.name).sort()).toEqual(["Digest", "Hourly"]);
  expect((await banner(context)).waiting!.count).toBe(2);
  await release(context);
  await s.tick();
  expect(await db.select().from(runs).where(eq(runs.triggerId, id))).toEqual([]);
});

/** `n` changes of the desk's table not matched yet, a millisecond apart, the first at `from`. */
const changes = (s: Awaited<ReturnType<typeof desk>>, n: number, from: Date, operation = "created") =>
  s.db.execute(sql`insert into events (id, workspace_id, owner_id, table_id, row_id, operation, changed_field_ids, before, after, actor, created_at)
    select ${operation} || i, ${s.context.workspaceId}, ${s.context.ownerId}, ${s.table.id}, 'row_' || i, ${operation}, '[]', '{}', '{}',
      jsonb_build_object('type', 'user', 'userId', ${s.context.ownerId}::text), ${from.toISOString()}::timestamptz + i * interval '1 ms'
    from generate_series(0, ${n - 1}::int) i`);

test("the banner counts up to 1,000 of what waits, of every kind, with the oldest; See what waits counts all", async () => {
  const s = await desk();
  const { context, db } = s;
  // The table's trigger watches from before every change here.
  await db.update(triggers).set({ lastCheckedAt: null }).where(eq(triggers.id, s.ids.table));
  await hold(context);
  await s.deliver();
  s.mailbox.push({ id: "m2" });
  await s.tick("2026-11-05T09:20:00Z");
  const first = new Date("2026-11-05T09:00:00Z");
  await changes(s, MAX_COUNTED - 2, first);
  // One no trigger watches.
  await changes(s, 1, new Date("2026-11-05T08:00:00Z"), "deleted");
  expect((await banner(context)).waiting).toEqual({ count: 1000, more: false, atLeast: false, oldest: first, stoppedPolls: [] });
  // The hourly schedule and the workflow's, due since.
  s.at.now = new Date("2026-11-05T10:00:10Z");
  expect((await banner(context)).waiting).toEqual({ count: 1000, more: true, atLeast: false, oldest: first, stoppedPolls: [] });
  s.at.now = new Date("2026-11-05T09:30:00Z");
  await s.deliver();
  expect((await banner(context)).waiting).toMatchObject({ count: 1000, more: true, oldest: first });
  const waits = await call(router.spending.waits, { subject: { scope: "automations" } }, { context });
  expect(waits.items.reduce((n, i) => n + i.pollItems + i.tableChanges, 0)).toBe(1001);
});

/** How many of the changes the banner's count reads, as each scan of theirs says. */
async function changesRead({ db, context }: Awaited<ReturnType<typeof desk>>) {
  // As the server's autovacuum does: the planner knows how many there are.
  await db.execute(sql`analyze`);
  type Node = { "Relation Name"?: string; "Actual Rows": number; "Actual Loops": number; "Rows Removed by Filter"?: number; Plans?: Node[] };
  const { rows } = (await db.execute(sql`explain (analyze, format json) ${waitingCounted(context.workspaceId)}`)) as unknown as {
    rows: { "QUERY PLAN": [{ Plan: Node }] | string }[];
  };
  const plan = rows[0]!["QUERY PLAN"];
  const nodes = (n: Node): Node[] => [n, ...(n.Plans ?? []).flatMap(nodes)];
  return nodes((typeof plan === "string" ? (JSON.parse(plan) as [{ Plan: Node }]) : plan)[0].Plan)
    .filter((n) => n["Relation Name"] === "events")
    .map((n) => (n["Actual Rows"] + (n["Rows Removed by Filter"] ?? 0)) * n["Actual Loops"]);
}

test("the banner reads at most 1,001 of the changes waiting", async () => {
  const s = await desk();
  await changes(s, 20_000, new Date(Date.now() + 60_000));
  expect(await changesRead(s)).toEqual([MAX_COUNTED + 1]);
});

test("the banner reads at most 1,001 changes nobody watches, and says it counts at least what it found", async () => {
  const s = await desk();
  const { context } = s;
  const field = await call(router.fields.create, { tableId: s.table.id, name: "Size", type: "number" }, { context });
  const config = { kind: "primitive" as const, tableId: s.table.id, operations: ["updated" as const], fields: [field.id] };
  await call(router.triggers.create, { agentId: s.agent.id, name: "Sizes", instructions: "Go.", config }, { context });
  await hold(context);
  // To no field a trigger watches, and from before the table's trigger began watching.
  await changes(s, 25_000, new Date(Date.now() + 60_000), "updated");
  await changes(s, 25_000, new Date("2026-11-05T08:00:00Z"));
  expect(await changesRead(s)).toEqual([MAX_COUNTED + 1]);
  expect((await banner(context)).waiting).toEqual({ count: 0, more: false, atLeast: true, oldest: null, stoppedPolls: [] });
  await s.deliver();
  expect((await banner(context)).waiting).toEqual({ count: 1, more: false, atLeast: true, oldest: s.at.now, stoppedPolls: [] });
});
