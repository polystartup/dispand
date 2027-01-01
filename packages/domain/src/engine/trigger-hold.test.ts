import { givePermissions } from "../agents/test-support.ts";
import { call } from "@orpc/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import {
  agents,
  audit,
  eventFires,
  pollItems,
  polls,
  questions,
  runs,
  spending,
  spendingLimits,
  teamPermissions,
  teams,
  tools,
  triggers,
  workspaceMembers,
} from "../db/schema.ts";
import { ensureBuiltinTeams } from "../workspace/permissions.ts";
import { stored } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { approveAs, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { callPlatformTool } from "../platform/call.ts";
import { proposalView } from "../platform/proposals.ts";
import { waitingCounts } from "../spending/waits.ts";
import type { PollCaller } from "../tools/poll.ts";
import type { TriggerConfig } from "../triggers/model.ts";
import { MAX_HELD_POLL_ITEMS, MAX_WAITING_DELIVERIES, receiveDelivery } from "../triggers/webhooks.ts";
import { Engine } from "./engine.ts";
import { LIMITS_SWEEP_MS, Scheduler } from "./scheduler.ts";
import { FakeAdapter } from "./test-support.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** An agent on a primitive table and a mail tool a poll reads (`mailbox`), and a scheduler on a clock the test moves. */
/** A webhook on hold, with its sender. */
async function heldWebhook() {
  const s = await setup();
  const hook = await s.watch("webhook");
  const send = await s.sender(hook.id);
  await s.hold(hook.id);
  return { s, hook, send };
}

/** New mail, a changed row and a missed hourly run, then a tick. */
async function missAll(s: Awaited<ReturnType<typeof setup>>) {
  s.mailbox.push({ id: "m1" });
  await s.write("Ada");
  s.time.add(61 * MINUTE);
  await s.scheduler.tick();
}

async function setup() {
  let now = new Date("2026-11-12T09:00:00Z");
  const time = { now: () => now, add: (ms: number) => (now = new Date(now.getTime() + ms)) };
  const engineContext = await ownerContext();
  const { db, ownerId, workspaceId } = engineContext;
  const engine = new Engine(db, new FakeAdapter());
  onTestFinished(() => engine.stop());
  const context = { ...engineContext, engine, now: time.now };
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data", "configure"] }, { context });
  const clients = await call(router.tables.create, { name: "Clients" }, { context });
  const name = (await call(router.tables.get, { id: clients.id }, { context })).fields[0]!;
  await call(router.tables.setPrimitive, { id: clients.id, primitive: true }, { context });
  await db.insert(tools).values({
    id: "tool_mail",
    workspaceId,
    ownerId,
    name: "Mail",
    kind: "http",
    url: "https://mcp.example.com",
    actions: [{ name: "list", description: "", readOnly: true, pollable: true }],
  } as never);
  await givePermissions(db, agent.id, "tool_mail", { unasked: ["list"] });
  const mailbox: { id: string }[] = [];
  /** What each poll asked: `top` items a page, `from` the token the page before gave; without `top`, the whole mailbox. */
  const calls: { top?: number; from?: string }[] = [];
  /** What the service's page tokens begin with: changed, it refuses those it gave before. */
  const tokens = { prefix: "" };
  /** What runs after each call is recorded, before it answers. */
  const onCall: { run?: () => Promise<unknown> } = {};
  const caller: PollCaller = {
    call: async (_tool: unknown, _work: unknown, _action: string, args: { top?: number; from?: string }) => {
      calls.push(args);
      await onCall.run?.();
      if (!args.top) return Promise.resolve({ ok: true, data: [...mailbox] });
      if (args.from && !args.from.startsWith(tokens.prefix)) return Promise.resolve({ ok: false, error: "The page token expired." });
      const from = Number(args.from?.slice(tokens.prefix.length) ?? 0);
      const next = from + args.top;
      return Promise.resolve({
        ok: true,
        data: { items: mailbox.slice(from, next), ...(next < mailbox.length ? { next: `${tokens.prefix}${next}` } : {}) },
      });
    },
  } as never;
  const scheduler = new Scheduler(db, engine, { now: time.now, polls: caller });
  const CONFIGS = {
    poll: { kind: "poll", toolId: "tool_mail", action: "list", arguments: {}, itemsPath: "", idPath: "id", interval: 60 },
    walk: {
      kind: "poll",
      toolId: "tool_mail",
      action: "list",
      arguments: { top: 400 },
      itemsPath: "items",
      idPath: "id",
      interval: 60,
      continuation: { path: "next", argument: "from" },
    },
    primitive: { kind: "primitive", tableId: clients.id, operations: ["created"] },
    webhook: { kind: "webhook" },
    schedule: { kind: "schedule", cron: "0 * * * *", timezone: "UTC" },
  } satisfies Record<string, TriggerConfig>;
  const watch = (kind: keyof typeof CONFIGS, rateCap = 60, as: { db: typeof db } = context) =>
    call(
      router.triggers.create,
      { agentId: agent.id, name: "Watch", instructions: "Work.", rateCap, config: CONFIGS[kind] },
      { context: as as typeof context },
    );
  const sender = async (id: string, as: { db: typeof db } = context) => {
    const { path } = await call(router.triggers.replaceUrl, { id }, { context: as as typeof context });
    return (body: string) =>
      receiveDelivery(
        db,
        context.secrets,
        {
          secret: path.slice("/hooks/".length),
          body,
          raw: Buffer.from(body),
          signatures: { github: null, githubEvent: null, stripe: null, hmac: null, standard: null, standardId: null, standardTimestamp: null },
          bytes: Buffer.byteLength(body),
          contentType: "text/plain",
          key: body,
        },
        time.now(),
      ).then((r) => r.result);
  };
  /** A Job of the agent, still going, and what its tools answer. */
  const job = async () => {
    const button = { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual" as const, placement: "button" as const } };
    const trigger = await call(router.triggers.create, button, { context });
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
    const identity = { runId, ownerId, workspaceId, agentId: agent.id };
    const tool = (name: string, input: unknown) => callPlatformTool(context, identity, name, input);
    /** Proposes one write; gives the proposal's id. */
    const propose = async (name: string, input: unknown) => {
      const made = await tool("propose", { outcome: "Quiet it", difference: "It starts nothing.", items: [{ tool: name, input }] });
      return (made as { output: { proposalId: string } }).output.proposalId;
    };
    return { identity, tool, propose };
  };
  return {
    context,
    db,
    agent,
    job,
    time,
    scheduler,
    mailbox,
    calls,
    onCall,
    tokens,
    watch,
    sender,
    write: (value: string) => call(router.rows.create, { tableId: clients.id, values: { [name.id]: value } }, { context }),
    hold: (id: string, as = context) => call(router.triggers.hold, { id }, { context: as }),
    release: (id: string, as = context) => call(router.triggers.release, { id }, { context: as }),
    drop: (id: string, expected: number, as = context) => call(router.triggers.dropWaiting, { id, expected }, { context: as }),
    get: (id: string) => call(router.triggers.get, { id }, { context }),
    jobsOf: (id: string) => db.select().from(runs).where(eq(runs.triggerId, id)).orderBy(asc(runs.createdAt)),
    rowOf: async (id: string) => (await db.select().from(triggers).where(eq(triggers.id, id)))[0]!,
  };
}

test("trigger hold › a poll item, a row change and a delivery that arrive during a hold start nothing, and each starts its Job once released", async () => {
  const s = await setup();
  const [poll, change, hook] = [await s.watch("poll"), await s.watch("primitive"), await s.watch("webhook")];
  const send = await s.sender(hook.id);
  // The poll's baseline, before the hold.
  await s.scheduler.tick();
  const heldAt = s.time.now();
  for (const t of [poll, change, hook]) expect(await s.hold(t.id)).toMatchObject({ heldAt, waiting: 0, oldestWaiting: null });
  s.time.add(2 * MINUTE);
  const arrived = s.time.now();
  s.mailbox.push({ id: "m1" });
  await s.write("Ada");
  expect(await send("push")).toBe("stored");
  for (let i = 0; i < 3; i++) {
    expect(await s.scheduler.tick()).toEqual([]);
    s.time.add(2 * MINUTE);
  }
  for (const t of [poll, change, hook]) {
    expect(await s.jobsOf(t.id)).toEqual([]);
    expect(await s.get(t.id)).toMatchObject({ enabled: true, heldAt, waiting: 1, oldestWaiting: expect.any(Date) });
  }
  expect((await s.get(poll.id)).oldestWaiting).toEqual(arrived);
  for (const t of [poll, change, hook]) expect(await s.release(t.id)).toMatchObject({ heldAt: null, heldBy: null, waiting: 1 });
  expect(await s.scheduler.tick()).toHaveLength(3);
  for (const t of [poll, change, hook]) {
    expect(await s.jobsOf(t.id)).toHaveLength(1);
    expect(await s.get(t.id)).toMatchObject({ waiting: 0 });
  }
});

test("trigger hold › released, a trigger starts at most its hourly cap, the oldest first, and the rest an hour later", async () => {
  const s = await setup();
  const hook = await s.watch("webhook", 2);
  const send = await s.sender(hook.id);
  await s.hold(hook.id);
  for (const body of ["a", "b", "c"]) {
    await send(body);
    s.time.add(MINUTE);
  }
  await s.release(hook.id);
  await s.scheduler.tick();
  await s.scheduler.tick();
  const told = async () => (await s.jobsOf(hook.id)).map((j) => (j.cause as { itemId: string }).itemId).sort();
  expect(await told()).toEqual(["key:a", "key:b"]);
  s.time.add(61 * MINUTE);
  await s.scheduler.tick();
  expect(await told()).toEqual(["key:a", "key:b", "key:c"]);
});

test("trigger hold › a webhook on hold takes deliveries up to today's limit, then refuses them", async () => {
  const { s, hook, send } = await heldWebhook();
  for (let i = 0; i < MAX_WAITING_DELIVERIES; i++) expect(await send(`d${i}`)).toBe("stored");
  expect(await send("one more")).toBe("full");
  expect(await s.get(hook.id)).toMatchObject({ waiting: MAX_WAITING_DELIVERIES });
});

test("trigger hold › hold, release and drop leave the owner, who changed it last and when; each leaves its Audit row", async () => {
  const s = await setup();
  const hook = await s.watch("webhook");
  const send = await s.sender(hook.id);
  const before = await s.rowOf(hook.id);
  const bob = { ...(await personContext(s.context, "bob", "member")), now: s.time.now };
  const same = async () => {
    const { ownerId, changedBy, updatedAt, workspaceKey, enabled } = await s.rowOf(hook.id);
    expect({ ownerId, changedBy, updatedAt, workspaceKey, enabled }).toEqual({
      ownerId: before.ownerId,
      changedBy: before.changedBy,
      updatedAt: before.updatedAt,
      workspaceKey: before.workspaceKey,
      enabled: true,
    });
  };
  const heldAt = s.time.now();
  expect(await s.hold(hook.id, bob as never)).toMatchObject({ heldAt, heldBy: "bob", owner: { you: false } });
  await same();
  // Held again by someone else: it stays as it was, with no second row.
  s.time.add(MINUTE);
  expect(await s.hold(hook.id)).toMatchObject({ heldAt, heldBy: "bob" });
  await send("a");
  await send("b");
  expect(await s.drop(hook.id, 2, bob as never)).toEqual({ items: 2 });
  expect(await s.drop(hook.id, 0, bob as never)).toEqual({ items: 0 });
  await same();
  await s.release(hook.id, bob as never);
  await s.release(hook.id);
  await same();
  const rows = await s.db.select().from(audit).where(eq(audit.resourceId, hook.id));
  const details = { agentId: hook.agentId, triggerName: "Watch", triggerKind: "webhook" };
  expect(rows.filter((r) => ["trigger.held", "trigger.released", "trigger.dropped"].includes(r.action)).map((r) => [r.action, r.actor, r.details])).toEqual(
    expect.arrayContaining([
      ["trigger.held", { type: "user", userId: "bob" }, details],
      ["trigger.dropped", { type: "user", userId: "bob" }, { ...details, items: 2 }],
      ["trigger.released", { type: "user", userId: "bob" }, details],
    ]),
  );
  expect(rows.filter((r) => ["trigger.held", "trigger.released", "trigger.dropped"].includes(r.action))).toHaveLength(3);
});

test("trigger hold › what waits is dropped only during the hold: marked so, it never starts, and the trigger stays on hold", async () => {
  const s = await setup();
  const [change, hook] = [await s.watch("primitive"), await s.watch("webhook")];
  const send = await s.sender(hook.id);
  await expect(s.drop(hook.id, 0)).rejects.toMatchObject({ code: "CONFLICT" });
  for (const t of [change, hook]) await s.hold(t.id);
  await send("a");
  await s.write("Ada");
  await s.scheduler.tick();
  for (const t of [change, hook]) expect(await s.drop(t.id, 1)).toEqual({ items: 1 });
  const dropped = { status: "stopped", message: stored("triggers.droppedOnHold") };
  expect(await s.db.select({ status: pollItems.status, message: pollItems.message }).from(pollItems)).toEqual([dropped]);
  expect(await s.db.select({ status: eventFires.status, message: eventFires.message }).from(eventFires)).toEqual([dropped]);
  for (const t of [change, hook]) {
    expect((await s.get(t.id)).heldAt).not.toBeNull();
    await s.release(t.id);
  }
  expect(await s.scheduler.tick()).toEqual([]);
  for (const t of [change, hook]) expect(await s.jobsOf(t.id)).toEqual([]);
});

test("trigger hold › a schedule on hold fires once on release, for the latest time it missed, and takes no claim from others meanwhile", async () => {
  const s = await setup();
  const hourly = await s.watch("schedule");
  await s.hold(hourly.id);
  // More held ones than a tick claims, due before the one that isn't held.
  const held = await Promise.all(Array.from({ length: 20 }, () => s.watch("schedule")));
  for (const t of held) await s.hold(t.id);
  s.time.add(MINUTE);
  const going = await s.watch("schedule");
  s.time.add(3 * 60 * MINUTE + 29 * MINUTE);
  await s.scheduler.tick();
  expect(await s.jobsOf(going.id)).toHaveLength(1);
  expect(await s.jobsOf(hourly.id)).toEqual([]);
  await s.release(hourly.id);
  await s.scheduler.tick();
  await s.scheduler.tick();
  expect((await s.jobsOf(hourly.id)).map((j) => j.trigger)).toEqual([expect.objectContaining({ type: "schedule", scheduledFor: "2026-11-12T12:00:00.000Z" })]);
  expect(await s.get(hourly.id)).toMatchObject({ nextFireAt: new Date("2026-11-12T13:00:00Z") });
});

test("trigger hold › what waits on a trigger on hold names no budget, which never counts it; released, the budget holds it", async () => {
  const s = await setup();
  const [change, hook] = [await s.watch("primitive"), await s.watch("webhook")];
  const send = await s.sender(hook.id);
  await s.db
    .insert(spendingLimits)
    .values({ id: "lim", workspaceId: s.context.workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 100 });
  await s.db.insert(spending).values({
    id: "sp",
    workspaceId: s.context.workspaceId,
    scope: "workspace",
    periodStart: new Date("2026-11-01T00:00:00Z"),
    periodEnd: new Date("2026-12-01T00:00:00Z"),
    settledMicros: 1_000_000,
  });
  await send("a");
  await s.write("Ada");
  await s.scheduler.tick();
  const counted = () => waitingCounts(s.db, s.context.workspaceId, { scope: "workspace", period: "month" });
  expect(await counted()).toMatchObject({ pollItems: 1, tableChanges: 1 });
  for (const t of [change, hook]) await s.hold(t.id);
  // At once: no tick visits a held trigger.
  expect(await counted()).toMatchObject({ pollItems: 0, tableChanges: 0 });
  await send("b");
  await s.scheduler.tick();
  expect(await counted()).toMatchObject({ pollItems: 0, tableChanges: 0 });
  expect((await s.db.select({ by: pollItems.heldBy }).from(pollItems)).map((i) => i.by)).toEqual([null, null]);
  for (const t of [change, hook]) await s.release(t.id);
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await counted()).toMatchObject({ pollItems: 2, tableChanges: 1 });
});

test("trigger hold › a chat, a button and a trigger that is off can't be held; turned off while held, what waits is refused as any off trigger's", async () => {
  const s = await setup();
  const button = await call(
    router.triggers.create,
    { agentId: (await s.watch("webhook")).agentId, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: s.context },
  );
  await expect(s.hold(button.id)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(s.hold("trigger_none")).rejects.toMatchObject({ code: "NOT_FOUND" });
  const change = await s.watch("primitive");
  await s.hold(change.id);
  await s.write("Ada");
  await s.scheduler.tick();
  await call(router.triggers.update, { id: change.id, enabled: false }, { context: s.context });
  await expect(s.hold(change.id)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await s.scheduler.tick();
  expect((await s.db.select({ status: eventFires.status }).from(eventFires)).map((f) => f.status)).toEqual(["refused"]);
  // An edit leaves the hold: turned on again, it is still on hold.
  expect(await call(router.triggers.update, { id: change.id, enabled: true }, { context: s.context })).toMatchObject({ heldAt: expect.any(Date) });
  s.time.add(DAY);
  await s.write("Bob");
  expect(await s.scheduler.tick()).toEqual([]);
});

test("trigger hold › an agent's turn-off, deletion or dropping change of a trigger a person holds is a proposal: all that waits stays, and starts once the person releases", async () => {
  const s = await setup();
  const [hook, poll, change, hourly] = [await s.watch("webhook"), await s.watch("poll"), await s.watch("primitive"), await s.watch("schedule")];
  const send = await s.sender(hook.id);
  await s.scheduler.tick();
  for (const t of [hook, poll, change, hourly]) await s.hold(t.id);
  for (const body of ["a", "b", "c"]) expect(await send(body)).toBe("stored");
  await missAll(s);
  const { identity, tool } = await s.job();
  const changes = [
    { tool: "triggers_update", input: { id: hook.id, enabled: false } },
    { tool: "triggers_delete", input: { id: hook.id } },
    { tool: "triggers_update", input: { id: poll.id, config: { ...poll.config, itemsPath: "items" } } },
    { tool: "triggers_update", input: { id: change.id, config: { ...change.config, operations: ["deleted"] } } },
    { tool: "triggers_update", input: { id: hourly.id, config: { ...hourly.config, cron: "0 9 * * *" } } },
  ];
  const asJob = { context: { ...s.context, job: identity } as never };
  for (const c of changes) {
    expect(await tool(c.tool, c.input)).toMatchObject({ ok: false, error: expect.stringMatching(/needs the owner's approval/) });
    expect(await tool("propose", { outcome: "Quiet it", difference: "It starts nothing.", items: [c] })).toMatchObject({
      ok: true,
      output: { proposalId: expect.any(String) },
    });
    // Called past that check, as when the person's hold lands just after it: refused under the trigger's lock.
    const act = c.tool === "triggers_delete" ? call(router.triggers.delete, c.input, asJob) : call(router.triggers.update, c.input as never, asJob);
    await expect(act).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "triggers.heldByPerson" } });
  }
  // What drops nothing isn't refused there.
  await call(router.triggers.update, { id: poll.id, config: { ...poll.config, interval: 120 } as never }, asJob);
  expect(await s.scheduler.tick()).toEqual([]);
  for (const [t, waiting] of [
    [hook, 3],
    [poll, 1],
    [change, 1],
  ] as const)
    expect(await s.get(t.id)).toMatchObject({ enabled: true, heldAt: expect.any(Date), waiting });
  for (const t of [hook, poll, change, hourly]) await s.release(t.id);
  await s.scheduler.tick();
  await s.scheduler.tick();
  for (const [t, jobs] of [
    [hook, 3],
    [poll, 1],
    [change, 1],
    [hourly, 1],
  ] as const)
    expect(await s.jobsOf(t.id)).toHaveLength(jobs);
  // On its own hold, the agent still turns its trigger off at once.
  await tool("triggers_hold", { id: hook.id });
  expect(await tool("triggers_update", { id: hook.id, enabled: false })).toMatchObject({ ok: true, output: { enabled: false } });
});

test("trigger hold › the card of a proposal says how many waiting items it would drop, counted each time it is shown", async () => {
  const s = await setup();
  const [hook, poll, change, free] = [await s.watch("webhook"), await s.watch("poll"), await s.watch("primitive"), await s.watch("webhook")];
  const send = await s.sender(hook.id);
  await s.scheduler.tick();
  for (const t of [hook, poll, change]) await s.hold(t.id);
  for (const body of ["a", "b", "c"]) await send(body);
  s.mailbox.push({ id: "m1" }, { id: "m2" });
  await s.write("Ada");
  s.time.add(2 * MINUTE);
  await s.scheduler.tick();
  const { propose } = await s.job();
  const shown = async (proposalId: string) => {
    const view = (await proposalView(s.db, s.context.ownerId, proposalId))!;
    return { drops: view.items[0]!.drops, lost: view.consequences.filter((c) => c.kind === "loss").length };
  };
  const off = await propose("triggers_update", { id: hook.id, enabled: false });
  const gone = await propose("triggers_delete", { id: hook.id });
  for (const id of [off, gone]) expect(await shown(id)).toEqual({ drops: 3, lost: 1 });
  await send("d");
  for (const id of [off, gone]) expect(await shown(id)).toEqual({ drops: 4, lost: 1 });
  expect(await shown(await propose("triggers_update", { id: poll.id, config: { ...poll.config, itemsPath: "items" } }))).toEqual({ drops: 2, lost: 1 });
  // A table change that still watches what waits loses none of it.
  const watching = (operations: string[]) => propose("triggers_update", { id: change.id, config: { ...change.config, operations } });
  expect(await shown(await watching(["deleted"]))).toEqual({ drops: 1, lost: 1 });
  expect(await shown(await watching(["created", "deleted"]))).toEqual({ drops: undefined, lost: 0 });
  // What loses nothing says nothing, nor does a trigger that isn't on hold, nor a proposal once decided.
  expect(await shown(await propose("triggers_update", { id: hook.id, name: "Calls" }))).toEqual({ drops: undefined, lost: 0 });
  expect(await shown(await propose("triggers_update", { id: free.id, enabled: false }))).toEqual({ drops: undefined, lost: 0 });
  await approveAs(s.db, off, s.context.ownerId);
  expect(await shown(off)).toEqual({ drops: undefined, lost: 0 });
});

test("trigger hold › a change proposed before a person's hold isn't applied after it: nothing is dropped, its item says so, and a new proposal applies", async () => {
  const s = await setup();
  const { tool, propose } = await s.job();
  const { ownerId } = s.context;
  const itemOf = async (proposalId: string) => (await proposalView(s.db, ownerId, proposalId))!.items[0]!;
  const apply = async (proposalId: string) => ((await tool("proposal_apply", { proposalId })) as { output: { items: { outcome: string }[] } }).output.items[0]!;
  for (const [name, input] of [
    ["triggers_update", { enabled: false }],
    ["triggers_delete", {}],
  ] as const) {
    const hook = await s.watch("webhook");
    const send = await s.sender(hook.id);
    // Proposed with no hold, over the agent's own, then under a person's hold since released: each before the hold that stands.
    const early = [await propose(name, { id: hook.id, ...input })];
    await tool("triggers_hold", { id: hook.id });
    early.push(await propose(name, { id: hook.id, ...input }));
    await s.hold(hook.id);
    early.push(await propose(name, { id: hook.id, ...input }));
    await s.release(hook.id);
    s.time.add(MINUTE);
    // One approved before the hold, the others after it.
    await approveAs(s.db, early[0]!, ownerId);
    await s.hold(hook.id);
    for (const body of ["a", "b", "c"]) await send(body);
    for (const id of early.slice(1)) await approveAs(s.db, id, ownerId);
    for (const id of early) {
      expect(await apply(id)).toMatchObject({ outcome: "refused", error: expect.stringMatching(/^This trigger changed since this change was proposed/) });
      expect(await itemOf(id)).toMatchObject({ used: true, failed: true, reason: { key: "triggers.moved" } });
    }
    expect(await s.get(hook.id)).toMatchObject({ enabled: true, heldAt: expect.any(Date), waiting: 3 });
    // Refused, it is used up: the same call again needs a new proposal, made knowing the hold.
    expect(await tool(name, { id: hook.id, ...input })).toMatchObject({ ok: false, error: expect.stringMatching(/needs the owner's approval/) });
    const again = await propose(name, { id: hook.id, ...input });
    await approveAs(s.db, again, ownerId);
    expect(await apply(again)).toMatchObject({ outcome: "made" });
    expect(await itemOf(again)).toMatchObject({ used: true, failed: false });
    expect(await itemOf(again)).not.toHaveProperty("reason");
    expect((await s.rowOf(hook.id))?.enabled ?? false).toBe(false);
  }
});

test("trigger hold › a release proposed under a person's hold doesn't end the hold they set again after it; a new proposal does", async () => {
  const s = await setup();
  const { tool, propose } = await s.job();
  const { ownerId } = s.context;
  const apply = async (proposalId: string) => ((await tool("proposal_apply", { proposalId })) as { output: { items: { outcome: string }[] } }).output.items[0]!;
  const hook = await s.watch("webhook");
  await s.hold(hook.id);
  const early = await propose("triggers_release", { id: hook.id });
  await approveAs(s.db, early, ownerId);
  await s.release(hook.id);
  s.time.add(MINUTE);
  await s.hold(hook.id);
  expect(await apply(early)).toMatchObject({ outcome: "refused", error: expect.stringMatching(/^This trigger changed since this change was proposed/) });
  expect(await s.get(hook.id)).toMatchObject({ heldAt: expect.any(Date) });
  const again = await propose("triggers_release", { id: hook.id });
  await approveAs(s.db, again, ownerId);
  expect(await apply(again)).toMatchObject({ outcome: "made" });
  expect(await s.get(hook.id)).toMatchObject({ heldAt: null });
});

test("trigger hold › a dropping change proposed before a person's hold isn't applied after it; one that drops nothing is, and so is any under the agent's own hold", async () => {
  const s = await setup();
  const { tool, propose } = await s.job();
  const poll = await s.watch("poll");
  await s.scheduler.tick();
  const elsewhere = { id: poll.id, config: { ...poll.config, itemsPath: "items" } };
  const [drops, keeps] = [await propose("triggers_update", elsewhere), await propose("triggers_update", { id: poll.id, name: "Mail" })];
  for (const id of [drops, keeps]) await approveAs(s.db, id, s.context.ownerId);
  await s.hold(poll.id);
  s.mailbox.push({ id: "m1" });
  s.time.add(2 * MINUTE);
  await s.scheduler.tick();
  expect(await tool("triggers_update", elsewhere)).toMatchObject({ ok: false, error: expect.stringMatching(/^This trigger changed since/) });
  expect(await s.get(poll.id)).toMatchObject({ waiting: 1, config: { itemsPath: "" } });
  expect(await tool("triggers_update", { id: poll.id, name: "Mail" })).toMatchObject({ ok: true, output: { name: "Mail", waiting: 1 } });
  await s.release(poll.id);
  const own = await propose("triggers_update", elsewhere);
  await approveAs(s.db, own, s.context.ownerId);
  await tool("triggers_hold", { id: poll.id });
  expect(await tool("triggers_update", elsewhere)).toMatchObject({ ok: true, output: { config: { itemsPath: "items" } } });
});

test("trigger hold › a person's turn-off about fewer than wait now changes nothing; about as many, what waits goes", async () => {
  const { s, hook, send } = await heldWebhook();
  for (const body of ["a", "b", "c"]) await send(body);
  const turnOff = (expected: number) => call(router.triggers.update, { id: hook.id, enabled: false, expected }, { context: s.context });
  await expect(turnOff(2)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "triggers.moreWaiting" } });
  await s.scheduler.tick();
  expect(await s.get(hook.id)).toMatchObject({ enabled: true, heldAt: expect.any(Date), waiting: 3 });
  expect(await turnOff(3)).toMatchObject({ enabled: false });
  await s.scheduler.tick();
  expect(await s.get(hook.id)).toMatchObject({ waiting: 0 });
  expect(await s.jobsOf(hook.id)).toEqual([]);
});

test("trigger hold › a deletion about fewer than wait now deletes nothing; about as many, it goes through", async () => {
  const { s, hook, send } = await heldWebhook();
  for (const body of ["a", "b", "c"]) await send(body);
  const remove = (expected: number) => call(router.triggers.delete, { id: hook.id, expected }, { context: s.context });
  await expect(remove(1)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "triggers.moreWaiting" } });
  expect(await s.get(hook.id)).toMatchObject({ enabled: true, heldAt: expect.any(Date), waiting: 3 });
  await remove(3);
  expect(await s.rowOf(hook.id)).toBeUndefined();
});

test("trigger hold › an edit that drops what waits, about fewer than wait now, changes nothing; a schedule's missed run counts as one", async () => {
  const s = await setup();
  const [poll, change, hourly] = [await s.watch("poll"), await s.watch("primitive"), await s.watch("schedule")];
  await s.scheduler.tick();
  for (const t of [poll, change, hourly]) await s.hold(t.id);
  const edit = (id: string, config: unknown, expected: number) =>
    call(router.triggers.update, { id, config: config as TriggerConfig, expected }, { context: s.context });
  // Nothing missed yet: about none, another schedule is saved.
  await edit(hourly.id, { ...hourly.config, cron: "30 * * * *" }, 0);
  await missAll(s);
  const edits = [
    { id: poll.id, config: { ...poll.config, itemsPath: "items" } },
    { id: change.id, config: { ...change.config, operations: ["deleted"] } },
    { id: hourly.id, config: { ...hourly.config, cron: "0 9 * * *" } },
  ];
  for (const { id, config } of edits) {
    const before = await s.rowOf(id);
    await expect(edit(id, config, 0)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "triggers.moreWaiting" } });
    expect(await s.rowOf(id)).toEqual(before);
    expect(await edit(id, config, 1)).toMatchObject({ config, heldAt: expect.any(Date) });
  }
  // The poll's new source and the narrower table change each record what they dropped.
  const dropped = await s.db.select({ id: audit.resourceId, details: audit.details }).from(audit).where(eq(audit.action, "trigger.dropped"));
  expect(dropped).toEqual([poll, change].map((t) => ({ id: t.id, details: expect.objectContaining({ items: 1 }) })));
  // Turned off, a schedule says nothing waits, whatever it missed: that isn't refused.
  s.time.add(DAY);
  expect(await call(router.triggers.update, { id: hourly.id, enabled: false, expected: 0 }, { context: s.context })).toMatchObject({ enabled: false });
});

test("trigger hold › a table change on hold that watches less drops what it no longer watches at once: watching it again brings none of it back", async () => {
  const s = await setup();
  const change = await s.watch("primitive");
  await s.hold(change.id);
  await s.write("Ada");
  await s.scheduler.tick();
  expect(await s.get(change.id)).toMatchObject({ waiting: 1 });
  const edit = (operations: string[], expected?: number) =>
    call(router.triggers.update, { id: change.id, config: { ...change.config, operations } as TriggerConfig, expected }, { context: s.context });
  // Still watched: kept.
  await edit(["created", "deleted"]);
  expect(await s.get(change.id)).toMatchObject({ waiting: 1 });
  await edit(["deleted"], 1);
  expect(await s.get(change.id)).toMatchObject({ waiting: 0 });
  await edit(["created"], 0);
  await s.release(change.id);
  s.time.add(MINUTE);
  await s.scheduler.tick();
  expect(await s.jobsOf(change.id)).toEqual([]);
});

test("trigger hold › turning a trigger on hold off drops what waits at once: turned on again before any tick and released, it starts nothing", async () => {
  const s = await setup();
  const hook = await s.watch("webhook");
  const change = await s.watch("primitive");
  await s.hold(hook.id);
  await s.hold(change.id);
  const send = await s.sender(hook.id);
  await send("a");
  await send("b");
  await s.write("Ada");
  await s.scheduler.tick();
  const turn = (id: string, enabled: boolean, expected?: number) => call(router.triggers.update, { id, enabled, expected }, { context: s.context });
  for (const [t, n] of [
    [hook, 2],
    [change, 1],
  ] as const) {
    expect(await s.get(t.id)).toMatchObject({ waiting: n });
    await turn(t.id, false, n);
    expect(await s.get(t.id)).toMatchObject({ waiting: 0 });
    await turn(t.id, true);
    await s.hold(t.id);
    await s.release(t.id);
  }
  s.time.add(MINUTE);
  await s.scheduler.tick();
  for (const t of [hook, change]) expect(await s.jobsOf(t.id)).toEqual([]);
  const dropped = await s.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "trigger.dropped"));
  expect(dropped.map((r) => r.details)).toEqual([expect.objectContaining({ items: 2 }), expect.objectContaining({ items: 1 })]);
});

/** More held triggers than a tick visits (`EVENT_BATCH`), each made before the live ones. */
const HELD = 130;
const LIVE = 10;

test("trigger hold › more held webhooks than a tick visits never keep the live ones from starting", async () => {
  const s = await setup();
  const watchAll = async (n: number) => {
    const made = [];
    for (let i = 0; i < n; i++) made.push(await s.watch("webhook"));
    return made;
  };
  const held = await watchAll(HELD);
  for (const t of held) {
    await s.hold(t.id);
    expect(await (await s.sender(t.id))("waits")).toBe("stored");
  }
  s.time.add(MINUTE);
  const live = await watchAll(LIVE);
  for (const t of live) expect(await (await s.sender(t.id))("starts")).toBe("stored");
  expect(await s.scheduler.tick()).toHaveLength(LIVE);
  for (const t of live) expect(await s.jobsOf(t.id)).toHaveLength(1);
  expect(await s.scheduler.tick()).toEqual([]);
});

test("trigger hold › more held table-change triggers than a tick visits never keep a live one's waiting changes from starting", async () => {
  const s = await setup();
  const held = [];
  for (let i = 0; i < HELD; i++) held.push(await s.watch("primitive"));
  for (const t of held) await s.hold(t.id);
  const live = [];
  for (let i = 0; i < LIVE; i++) live.push(await s.watch("primitive", 1));
  await s.write("Ada");
  await s.write("Bob");
  // Each live one starts its first change, and its second waits for the hour's cap beside the held ones'.
  expect(await s.scheduler.tick()).toHaveLength(LIVE);
  for (const t of live) expect(await s.get(t.id)).toMatchObject({ waiting: 1 });
  s.time.add(61 * MINUTE);
  expect(await s.scheduler.tick()).toHaveLength(LIVE);
  for (const t of live) expect(await s.jobsOf(t.id)).toHaveLength(2);
  expect(await s.get(held[0]!.id)).toMatchObject({ waiting: 2 });
});

test("trigger hold › an answer about fewer than wait now drops and releases nothing; about as many or more, it goes through", async () => {
  const s = await setup();
  const [change, hook] = [await s.watch("primitive"), await s.watch("webhook")];
  const send = await s.sender(hook.id);
  for (const t of [change, hook]) await s.hold(t.id);
  for (const body of ["a", "b"]) {
    await send(body);
    await s.write(body);
  }
  await s.scheduler.tick();
  const release = (id: string, expected: number) => call(router.triggers.release, { id, expected }, { context: s.context });
  const more = { code: "CONFLICT", data: { key: "triggers.moreWaiting" } };
  for (const t of [change, hook]) {
    await expect(s.drop(t.id, 1)).rejects.toMatchObject(more);
    await expect(release(t.id, 1)).rejects.toMatchObject(more);
    expect(await s.get(t.id)).toMatchObject({ heldAt: expect.any(Date), waiting: 2 });
  }
  expect((await s.db.select({ action: audit.action }).from(audit)).map((a) => a.action)).not.toContain("trigger.dropped");
  expect(await s.drop(change.id, 2)).toEqual({ items: 2 });
  expect(await release(hook.id, 3)).toMatchObject({ heldAt: null, waiting: 2 });
  expect(await s.scheduler.tick()).toHaveLength(2);
});

test("trigger hold › a held poll with 1,000 items waiting takes no claim and keeps its cursor; released, it reads on from there", async () => {
  const s = await setup();
  const walk = await s.watch("walk", 1);
  await s.scheduler.tick();
  await s.hold(walk.id);
  s.mailbox.push(...Array.from({ length: 2_100 }, (_, i) => ({ id: `m${i}` })));
  s.calls.length = 0;
  s.time.add(2 * MINUTE);
  await s.scheduler.tick();
  // The page that reaches the bound is kept whole, and the walk stops after it.
  expect(s.calls.map((c) => c.from)).toEqual([undefined, "400", "800"]);
  expect(await s.get(walk.id)).toMatchObject({ waiting: 1_200 });
  const { pollCursor, lastCheckedAt } = await s.rowOf(walk.id);
  expect(pollCursor).toMatchObject({ token: "1200" });
  const read = await s.db.$count(polls);
  s.time.add(DAY);
  const { nextFireAt } = await s.rowOf(walk.id);
  for (let i = 0; i < 2; i++) expect(await s.scheduler.tick()).toEqual([]);
  expect(s.calls).toHaveLength(3);
  expect(await s.db.$count(polls)).toBe(read);
  expect(await s.rowOf(walk.id)).toMatchObject({ pollCursor, lastCheckedAt, nextFireAt });
  await s.release(walk.id);
  await s.scheduler.tick();
  expect(s.calls.slice(3).map((c) => c.from)).toEqual(["1200", "1600", "2000"]);
  expect(await s.rowOf(walk.id)).toMatchObject({ pollCursor: null });
  expect(await s.db.$count(pollItems, eq(pollItems.triggerId, walk.id))).toBe(2_100);
});

test("trigger hold › a poll whose service refuses the page token kept through a hold reads its walk again from the first page: nothing is lost, and what arrives next starts its Job", async () => {
  const s = await setup();
  const walk = await s.watch("walk");
  await s.scheduler.tick();
  await s.hold(walk.id);
  s.mailbox.push(...Array.from({ length: 2_100 }, (_, i) => ({ id: `m${i}` })));
  s.time.add(2 * MINUTE);
  await s.scheduler.tick();
  const stopped = (await s.rowOf(walk.id)).pollCursor!;
  expect(stopped.token).toBe("1200");
  expect(await s.drop(walk.id, 1_200)).toEqual({ items: 1_200 });
  s.tokens.prefix = "week2:";
  s.time.add(7 * DAY);
  await s.release(walk.id);
  s.calls.length = 0;
  await s.scheduler.tick();
  expect(s.calls.map((c) => c.from)).toEqual(["1200"]);
  // The walk's query and its start stay: only its token goes.
  expect((await s.rowOf(walk.id)).pollCursor).toEqual({ ...stopped, token: null, tokenLost: 0 });
  s.time.add(2 * MINUTE);
  await s.scheduler.tick();
  expect(s.calls.slice(1).map((c) => c.from)).toEqual([undefined, "week2:400", "week2:800", "week2:1200", "week2:1600", "week2:2000"]);
  expect((await s.rowOf(walk.id)).pollCursor).toBeNull();
  const items = await s.db.select({ itemId: pollItems.itemId, status: pollItems.status }).from(pollItems).where(eq(pollItems.triggerId, walk.id));
  expect(items.map((i) => i.itemId).sort()).toEqual(s.mailbox.map((m) => m.id).sort());
  // What was dropped stays dropped, and what the walk had left starts as usual.
  expect(items.filter((i) => i.status === "stopped")).toHaveLength(1_200);
  expect(await s.jobsOf(walk.id)).toHaveLength(60);
  // The rest of the backlog out of the way, one that arrives after a release starts its Job.
  await s.hold(walk.id);
  expect(await s.drop(walk.id, 840)).toEqual({ items: 840 });
  await s.release(walk.id);
  s.mailbox.push({ id: "later" });
  s.time.add(61 * MINUTE);
  await s.scheduler.tick();
  const jobs = await s.jobsOf(walk.id);
  expect(jobs).toHaveLength(61);
  expect(jobs.at(-1)!.cause).toMatchObject({ itemId: "later" });
});

test("trigger hold › a held poll stops at exactly as many as it keeps, and reads again once some are dropped", async () => {
  const s = await setup();
  const poll = await s.watch("poll");
  await s.scheduler.tick();
  await s.hold(poll.id);
  const more = (n: number) => s.mailbox.push(...Array.from({ length: n }, (_, i) => ({ id: `m${s.mailbox.length + i}` })));
  const pass = async () => {
    s.time.add(2 * MINUTE);
    await s.scheduler.tick();
    return s.calls.length;
  };
  more(MAX_HELD_POLL_ITEMS - 1);
  expect(await pass()).toBe(2);
  more(1);
  expect(await pass()).toBe(3);
  more(1);
  expect(await pass()).toBe(3);
  expect(await s.drop(poll.id, MAX_HELD_POLL_ITEMS)).toEqual({ items: MAX_HELD_POLL_ITEMS });
  expect(await pass()).toBe(4);
  expect(await s.get(poll.id)).toMatchObject({ heldAt: expect.any(Date), waiting: 1 });
});

/** A trigger of Pat's, a member, on the owner's agent, and the agent made private by its owner: Pat may no longer open it. */
async function lostAgent(kind: "webhook" | "schedule") {
  const s = await setup();
  const pat = await personContext(s.context, "pat", "member");
  const trigger = await s.watch(kind, 60, pat);
  const send = kind === "webhook" ? await s.sender(trigger.id, pat) : null;
  const close = () => s.db.update(agents).set({ access: "private" }).where(eq(agents.id, s.agent.id));
  const open = () => s.db.update(agents).set({ access: "workspace" }).where(eq(agents.id, s.agent.id));
  const items = () => s.db.select().from(questions).where(eq(questions.addresseeId, "pat"));
  const audited = async () =>
    (await s.db.select().from(audit).where(eq(audit.resourceId, trigger.id)).orderBy(asc(audit.at)))
      .filter((a) => a.action === "trigger.held" || a.action === "trigger.released")
      .map((a) => [a.action, (a.details as { reason?: string }).reason]);
  return { s, pat, trigger, send, close, open, items, audited };
}

test("access wait › a delivery to a trigger whose owner lost its agent waits, they are told once whom to ask, and it starts once access is back", async () => {
  const { s, pat, trigger, send, close, open, items, audited } = await lostAgent("webhook");
  await close();
  expect(await send!("a")).toBe("stored");
  for (let i = 0; i < 2; i++) {
    expect(await s.scheduler.tick()).toEqual([]);
    s.time.add(2 * MINUTE);
  }
  expect(await s.jobsOf(trigger.id)).toEqual([]);
  const [item] = await items();
  expect(item).toMatchObject({
    status: "pending",
    payload: { notice: "accessHeld", source: { kind: "trigger", triggerId: trigger.id }, closed: { kind: "agent", id: s.agent.id }, ask: s.context.ownerId },
  });
  expect(await audited()).toEqual([["trigger.held", "accessLost"]]);
  // Pat reads neither the agent's name nor the trigger's while its agent is closed to them, nor whose the agent is: a manager
  // is whom they ask. And they can't close it.
  const [told] = await call(router.questions.notices, { status: "all" }, { context: pat });
  expect(told).toMatchObject({ notice: { notice: "accessHeld", closed: "agent" }, access: { name: null, agent: null, ask: null } });
  expect(JSON.stringify(told!.notice)).not.toContain(s.agent.id);
  // Pat's alone: no manager is told.
  expect((await call(router.questions.notices, { status: "all" }, { context: s.context })).filter((n) => n.notice.notice === "accessHeld")).toEqual([]);
  await expect(call(router.questions.acknowledge, { questionId: item!.id }, { context: pat })).rejects.toThrow();
  await open();
  expect(await s.scheduler.tick()).toHaveLength(1);
  expect((await items())[0]).toMatchObject({ status: "answered", answer: { kind: "notice", action: "released" }, answeredBy: { type: "nobody" } });
  expect(await audited()).toEqual([
    ["trigger.held", "accessLost"],
    ["trigger.released", "accessLost"],
  ]);
});

test("access wait › a trigger turned off while it waits for access ends its hold in Audit as a trigger's own row, by whoever turned it off", async () => {
  const { s, trigger, send, close, items } = await lostAgent("webhook");
  await close();
  expect(await send!("a")).toBe("stored");
  await s.scheduler.tick();
  expect(await items()).toHaveLength(1);
  expect(await call(router.triggers.update, { id: trigger.id, enabled: false, expected: 1 }, { context: s.context })).toMatchObject({ enabled: false });
  expect(await items()).toEqual([]);
  const [released] = (await s.db.select().from(audit).where(eq(audit.resourceId, trigger.id))).filter((a) => a.action === "trigger.released");
  // The same details as the hold's row, which keep a private trigger's rows its readers' once it is gone.
  expect(released).toMatchObject({
    actor: { type: "user", userId: s.context.ownerId },
    details: { agentId: s.agent.id, triggerName: trigger.name, triggerKind: "webhook", reason: "accessLost" },
  });
});

test("access wait › once everything that waited for access is dropped, its owner's item goes, and its hold ends in Audit", async () => {
  const { s, trigger, send, close, items, audited } = await lostAgent("webhook");
  await close();
  expect(await send!("a")).toBe("stored");
  await s.scheduler.tick();
  expect(await items()).toHaveLength(1);
  await s.hold(trigger.id);
  await s.drop(trigger.id, 1);
  // No tick visits a trigger with nothing waiting: the item goes with the last of it.
  expect(await items()).toEqual([]);
  // The hold for access, a person's own hold, then the end of the first.
  expect(await audited()).toEqual([
    ["trigger.held", "accessLost"],
    ["trigger.held", undefined],
    ["trigger.released", "accessLost"],
  ]);
});

test("access wait › a new event list that leaves out every delivery waiting for access takes its owner's item with them", async () => {
  const { s, trigger, send, close, items, audited } = await lostAgent("webhook");
  await close();
  expect(await send!("a")).toBe("stored");
  await s.scheduler.tick();
  expect(await items()).toHaveLength(1);
  // An event list its unnamed delivery isn't on: refused, and nothing is left for a tick to visit.
  await call(router.triggers.update, { id: trigger.id, config: { ...trigger.config, events: ["push"] } as never, expected: 1 }, { context: s.context });
  expect(await items()).toEqual([]);
  expect(await audited()).toEqual([
    ["trigger.held", "accessLost"],
    ["trigger.released", "accessLost"],
  ]);
});

test("access wait › whose the closed agent is goes to who holds Oversee now, a member included, never by role alone", async () => {
  const { s, pat, send, close } = await lostAgent("webhook");
  await close();
  expect(await send!("a")).toBe("stored");
  await s.scheduler.tick();
  const ask = async () => (await call(router.questions.notices, { status: "all" }, { context: pat }))[0]!.access?.ask;
  expect(await ask()).toBeNull();
  // Oversee given to the Members team: Pat, a member, is told whom to ask.
  await ensureBuiltinTeams(s.db, s.context.workspaceId);
  const [members] = await s.db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.workspaceId, s.context.workspaceId), eq(teams.builtin, "members")));
  await s.db.insert(teamPermissions).values({ teamId: members!.id, permission: "oversee" });
  expect(await ask()).not.toBeNull();
});

test("access wait › access back while no claim visits the trigger, held by hand: its item closes at the next sweep, and the hold stays", async () => {
  const { s, trigger, send, close, open, items, audited } = await lostAgent("webhook");
  await close();
  expect(await send!("a")).toBe("stored");
  await s.scheduler.tick();
  await s.hold(trigger.id);
  await open();
  s.time.add(LIMITS_SWEEP_MS);
  await s.scheduler.tick();
  expect(await items()).toMatchObject([{ status: "answered" }]);
  expect(await s.get(trigger.id)).toMatchObject({ heldAt: expect.any(Date) });
  expect((await audited()).at(-1)).toEqual(["trigger.released", "accessLost"]);
});

test("access wait › a trigger deleted, or turned off, behind the claims' back: the sweep takes its item away", async () => {
  const { s, trigger, send, close, items, audited } = await lostAgent("webhook");
  await close();
  expect(await send!("a")).toBe("stored");
  await s.scheduler.tick();
  await s.db.update(triggers).set({ enabled: false }).where(eq(triggers.id, trigger.id));
  s.time.add(LIMITS_SWEEP_MS);
  await s.scheduler.tick();
  expect(await items()).toEqual([]);
  expect((await audited()).at(-1)).toEqual(["trigger.released", "accessLost"]);
  // Deleted: what told of it goes, its row with it.
  const other = await lostAgent("webhook");
  await other.close();
  await other.send!("a");
  await other.s.scheduler.tick();
  await other.s.db.delete(triggers).where(eq(triggers.id, other.trigger.id));
  other.s.time.add(LIMITS_SWEEP_MS);
  await other.s.scheduler.tick();
  expect(await other.items()).toEqual([]);
  // Its deletion records its end: no row of the sweep's, which would show what a private one's hides.
  expect((await other.audited()).at(-1)).toEqual(["trigger.held", "accessLost"]);
});

test("access wait › a held trigger handed to someone who may open it: the sweep takes its old owner's item away, their hold ended", async () => {
  const { s, trigger, send, close, items, audited } = await lostAgent("webhook");
  await close();
  expect(await send!("a")).toBe("stored");
  await s.scheduler.tick();
  await s.hold(trigger.id);
  await s.db.update(triggers).set({ ownerId: s.agent.ownerId }).where(eq(triggers.id, trigger.id));
  s.time.add(LIMITS_SWEEP_MS);
  await s.scheduler.tick();
  expect(await items()).toEqual([]);
  expect((await audited()).at(-1)).toEqual(["trigger.released", "accessLost"]);
});

test("access wait › a schedule whose owner lost its agent fires nothing meanwhile, then once for its latest missed time", async () => {
  const { s, trigger, close, open, items } = await lostAgent("schedule");
  await close();
  s.time.add(61 * MINUTE);
  expect(await s.scheduler.tick()).toEqual([]);
  s.time.add(2 * 60 * MINUTE);
  expect(await s.scheduler.tick()).toEqual([]);
  expect(await items()).toHaveLength(1);
  await open();
  s.time.add(6 * MINUTE);
  expect(await s.scheduler.tick()).toHaveLength(1);
  expect(await s.jobsOf(trigger.id)).toHaveLength(1);
  expect((await items())[0]).toMatchObject({ status: "answered" });
});

test("access wait › a private trigger's owner who left: a delivery is not found, and nothing waits or is told", async () => {
  const { s, trigger, send, items } = await lostAgent("webhook");
  await s.db.update(triggers).set({ access: "private" }).where(eq(triggers.id, trigger.id));
  await s.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "pat"));
  expect(await send!("a")).toBe("not-found");
  await s.scheduler.tick();
  expect(await items()).toEqual([]);
  expect(await s.db.select().from(pollItems).where(eq(pollItems.triggerId, trigger.id))).toEqual([]);
});

test("access wait › a poll whose owner lost its agent calls nothing, and its item is no one's while the trigger is off or once it is deleted", async () => {
  const s = await setup();
  const pat = await personContext(s.context, "pat", "member");
  const poll = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Mail", instructions: "Work.", rateCap: 60, config: { kind: "webhook" } },
    { context: pat },
  );
  await s.db
    .update(triggers)
    .set({
      kind: "poll",
      config: { kind: "poll", toolId: "tool_mail", action: "list", arguments: {}, itemsPath: "", idPath: "id", interval: 60 },
      nextFireAt: s.time.now(),
    })
    .where(eq(triggers.id, poll.id));
  await s.db.update(agents).set({ access: "private" }).where(eq(agents.id, s.agent.id));
  s.mailbox.push({ id: "m1" });
  await s.scheduler.tick();
  s.time.add(61 * MINUTE);
  await s.scheduler.tick();
  expect(s.calls).toEqual([]);
  expect(await call(router.questions.notices, { status: "pending" }, { context: pat })).toHaveLength(1);
  // Off, it waits for nothing: its item is no one's.
  await s.db.update(triggers).set({ enabled: false }).where(eq(triggers.id, poll.id));
  expect(await call(router.questions.notices, { status: "pending" }, { context: pat })).toEqual([]);
  await s.db.update(triggers).set({ enabled: true }).where(eq(triggers.id, poll.id));
  expect(await call(router.questions.notices, { status: "pending" }, { context: pat })).toHaveLength(1);
  await s.db.delete(triggers).where(eq(triggers.id, poll.id));
  expect(await call(router.questions.notices, { status: "pending" }, { context: pat })).toEqual([]);
});

test("access wait › a poll whose owner can no longer use its tool account calls nothing, they are told once to ask for it, and it reads once they can", async () => {
  const s = await setup();
  const pat = await personContext(s.context, "pat", "member");
  const poll = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Mail", instructions: "Work.", rateCap: 60, config: { kind: "webhook" } },
    { context: pat },
  );
  await s.db
    .update(triggers)
    .set({
      kind: "poll",
      config: { kind: "poll", toolId: "tool_mail", action: "list", arguments: {}, itemsPath: "", idPath: "id", interval: 60 },
      nextFireAt: s.time.now(),
    })
    .where(eq(triggers.id, poll.id));
  const account = (access: "custom" | "workspace") =>
    s.db
      .update(tools)
      .set({ access: access as never, ownerId: s.context.ownerId })
      .where(eq(tools.id, "tool_mail"));
  // Custom with no one on its list, its owner's alone (Custom isn't open yet: its check lifted, as `poll-trigger.test.ts` does).
  await s.db.execute(sql`alter table tools drop constraint if exists tools_access_check`);
  // Put back as the schema has it, for the tests after this one on this database (`poll-trigger.test.ts` does the same).
  onTestFinished(async () => {
    await s.db.execute(sql`update tools set access = 'workspace' where access <> 'workspace'`);
    await s.db.execute(sql`alter table tools add constraint tools_access_check check ("tools"."access" in ('workspace'))`);
  });
  await account("custom");
  s.mailbox.push({ id: "m1" });
  for (let i = 0; i < 2; i++) {
    await s.scheduler.tick();
    s.time.add(61 * MINUTE);
  }
  expect(s.calls).toEqual([]);
  const items = await s.db.select().from(questions).where(eq(questions.addresseeId, "pat"));
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ status: "pending", payload: { closed: { kind: "account", id: "tool_mail" }, ask: s.context.ownerId } });
  // The trigger is still theirs to open; the account, and whose it is, they aren't told.
  const [told] = await call(router.questions.notices, { status: "pending" }, { context: pat });
  expect(told).toMatchObject({ notice: { notice: "accessHeld", closed: "account" }, access: { name: "Mail", agent: null, ask: null } });
  await account("workspace");
  await s.scheduler.tick();
  expect(s.calls.length).toBeGreaterThan(0);
  expect(await call(router.questions.notices, { status: "pending" }, { context: pat })).toEqual([]);
});

test("access wait › a poll whose owner loses its agent between two pages reads no further, its cursor where that page left it", async () => {
  const s = await setup();
  const pat = await personContext(s.context, "pat", "member");
  const walk = await call(
    router.triggers.create,
    { agentId: s.agent.id, name: "Mail", instructions: "Work.", rateCap: 60, config: { kind: "webhook" } },
    { context: pat },
  );
  const config = {
    kind: "poll",
    toolId: "tool_mail",
    action: "list",
    arguments: { top: 400 },
    itemsPath: "items",
    idPath: "id",
    interval: 60,
    continuation: { path: "next", argument: "from" },
  } as const;
  await s.db.update(triggers).set({ kind: "poll", config, nextFireAt: s.time.now() }).where(eq(triggers.id, walk.id));
  for (let i = 0; i < 900; i++) s.mailbox.push({ id: `m${i}` });
  s.onCall.run = () => s.db.update(agents).set({ access: "private" }).where(eq(agents.id, s.agent.id));
  await s.scheduler.tick();
  // The page read before stays read: the walk goes on from there once access is back, never further meanwhile.
  expect(s.calls).toHaveLength(1);
  expect((await s.rowOf(walk.id)).pollCursor).toMatchObject({ token: "400" });
});
