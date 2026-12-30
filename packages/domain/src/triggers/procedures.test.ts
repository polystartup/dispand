import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { agents, audit, organizations, runs, triggers, user, workspaceMembers, workspaces } from "../db/schema.ts";
import { buildPage } from "../pages/build.ts";
import { addVersion } from "../pages/versions.ts";
import { router } from "../rpc/router.ts";
import { forced } from "../db/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { runnerWithClis, asCli, harnessIn, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import type { TriggerConfig } from "./model.ts";
import { checkConfig, requireAgent } from "./procedures.ts";
import { deleteTriggers } from "../spending/kept.ts";

const NOW = new Date("2026-11-05T08:00:00Z");

async function setup() {
  const clock = { now: NOW };
  const context = { ...(await ownerContext()), now: () => clock.now };
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
  return { context, clock, harness, agent };
}

test("creates a manual chat trigger on the owner's agent", async () => {
  const { context, agent } = await setup();
  const created = await call(
    router.triggers.create,
    { agentId: agent.id, name: " Ask the clerk ", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  expect(created).toEqual({
    id: expect.stringMatching(/^trigger_/),
    plugin: null,
    edits: true,
    overridden: [],
    agentId: agent.id,
    name: "Ask the clerk",
    kind: "manual",
    enabled: true,
    access: "workspace",
    instructions: "",
    concurrency: "parallel",
    rateCap: 60,
    config: { kind: "manual", placement: "chat" },
    doneWhen: null,
    updatedAt: expect.any(Date),
    waitingForBudget: false,
    lastFires: [],
    lastEvents: [],
    lastPolls: [],
  });
  expect(await call(router.triggers.get, { id: created.id }, { context })).toEqual(created);
  expect(await call(router.triggers.list, { agentId: agent.id }, { context })).toEqual([created]);
  await call(router.triggers.delete, { id: created.id }, { context });
  expect(await call(router.triggers.list, { agentId: agent.id }, { context })).toEqual([]);
});

test("forms counts the trigger's forms on everyone's pages, and those on other people's, for its confirmation", async () => {
  const { context, agent } = await setup();
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  expect(await call(router.triggers.forms, { id: trigger.id }, { context })).toEqual({ forms: 0, others: 0, built: 0 });
  const mine = await call(router.pages.create, { title: "Mine" }, { context });
  await call(router.widgets.create, { pageId: mine.id, type: "trigger-form", triggerId: trigger.id }, { context });
  const bob = await personContext(context, "bob", "member");
  const his = await call(router.pages.create, { title: "His" }, { context: bob });
  await call(router.widgets.create, { pageId: his.id, type: "trigger-form", triggerId: trigger.id }, { context: bob });
  expect(await call(router.triggers.forms, { id: trigger.id }, { context })).toEqual({ forms: 2, others: 1, built: 0 });
  expect(await call(router.triggers.forms, { id: trigger.id }, { context: bob })).toEqual({ forms: 2, others: 1, built: 0 });
  // Another workspace's request finds no such trigger.
  const { b } = await secondWorkspace(context);
  await expect(call(router.triggers.forms, { id: trigger.id }, { context: b })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("forms counts the built pages whose latest version starts the trigger", async () => {
  const { context, agent } = await setup();
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const by = { code: "<p>Go</p>", agentId: agent.id, approvedBy: context.ownerId };
  const build = (startAgents: string[]) =>
    context.db.transaction((tx) => buildPage(tx, { workspaceId: context.workspaceId, title: "Desk", powers: { startAgents }, ...by }));
  const page = await build([trigger.id]);
  await build([trigger.id]);
  await build(["trigger_other"]);
  expect(await call(router.triggers.forms, { id: trigger.id }, { context })).toEqual({ forms: 0, others: 0, built: 2 });
  await context.db.transaction((tx) => addVersion(tx, context.workspaceId, { pageId: page.id, version: 2, powers: {}, ...by }));
  expect(await call(router.triggers.forms, { id: trigger.id }, { context })).toEqual({ forms: 0, others: 0, built: 1 });
});

test("an automatic trigger names whose its Jobs are, which stays its owner's whoever saves it, until someone takes it over; a manual one names no one", async () => {
  const { context, agent } = await setup();
  const weekly = await call(router.triggers.create, { agentId: agent.id, name: "Weekly", instructions: "Sum up.", config: schedule }, { context });
  const name = (await context.db.select({ name: user.name }).from(user).where(eq(user.id, context.ownerId)))[0]!.name;
  expect(weekly.owner).toEqual({ name, you: true });
  expect(weekly).not.toHaveProperty("changedBy");
  const bob = await personContext(context, "bob", "member");
  expect((await call(router.triggers.get, { id: weekly.id }, { context: bob })).owner).toEqual({ name, you: false });
  const renamed = await call(router.triggers.update, { id: weekly.id, name: "Monday" }, { context: bob });
  expect(renamed.owner).toEqual({ name, you: false });
  expect(renamed.changedBy).toEqual({ name: "bob", at: expect.any(Date) });
  await call(router.triggers.update, { id: weekly.id, takeOver: true, workspaceKey: true }, { context: bob });
  expect((await auditRows(context, "trigger.updated")).map((r) => r.details)).toEqual([
    { agentId: agent.id, triggerName: "Monday", triggerKind: "schedule", fields: 1 },
    { agentId: agent.id, triggerName: "Monday", triggerKind: "schedule", fields: 2, owner: "changed", workspaceKey: "on" },
  ]);
  expect((await call(router.triggers.get, { id: weekly.id }, { context })).owner).toEqual({ name: "bob", you: false });
  expect((await call(router.triggers.get, { id: weekly.id }, { context: bob })).owner).toEqual({ name: "bob", you: true });
  // Bob gone from the workspace, his name is no longer shown: his Jobs' questions go to someone else now.
  await context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "bob"));
  expect((await call(router.triggers.get, { id: weekly.id }, { context })).owner).toBeNull();
  const go = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  expect(go).not.toHaveProperty("owner");
});

const auditRows = (context: Awaited<ReturnType<typeof setup>>["context"], action: "trigger.created" | "trigger.updated" | "trigger.deleted") =>
  context.db
    .select({ actor: audit.actor, workspaceId: audit.workspaceId, resourceType: audit.resourceType, resourceId: audit.resourceId, details: audit.details })
    .from(audit)
    .where(eq(audit.action, action));
const schedule = { kind: "schedule", cron: "0 9 * * 1", timezone: "Europe/Paris" } as const;

test("creating a trigger writes its Audit row: its agent, name and kind, never its config or instructions", async () => {
  const { context, agent } = await setup();
  const created = await call(router.triggers.create, { agentId: agent.id, name: "Weekly", instructions: "Sum up the week.", config: schedule }, { context });
  expect(await auditRows(context, "trigger.created")).toEqual([
    {
      actor: { type: "user", userId: context.ownerId },
      workspaceId: context.workspaceId,
      resourceType: "trigger",
      resourceId: created.id,
      details: { agentId: agent.id, triggerName: "Weekly", triggerKind: "schedule" },
    },
  ]);
});

test("changing a trigger writes its Audit row with how many settings changed, never their values", async () => {
  const { context, agent } = await setup();
  const created = await call(router.triggers.create, { agentId: agent.id, name: "Weekly", instructions: "Sum up the week.", config: schedule }, { context });
  await call(router.triggers.update, { id: created.id, name: "Monday", config: { ...schedule, cron: "0 8 * * 1" } }, { context });
  expect(await auditRows(context, "trigger.updated")).toEqual([
    {
      actor: { type: "user", userId: context.ownerId },
      workspaceId: context.workspaceId,
      resourceType: "trigger",
      resourceId: created.id,
      details: { agentId: agent.id, triggerName: "Monday", triggerKind: "schedule", fields: 2 },
    },
  ]);
});

test("deleting a trigger writes its Audit row, with its name then", async () => {
  const { context, agent } = await setup();
  const created = await call(router.triggers.create, { agentId: agent.id, name: "Weekly", instructions: "Sum up the week.", config: schedule }, { context });
  await call(router.triggers.delete, { id: created.id }, { context });
  expect(await auditRows(context, "trigger.deleted")).toEqual([
    {
      actor: { type: "user", userId: context.ownerId },
      workspaceId: context.workspaceId,
      resourceType: "trigger",
      resourceId: created.id,
      details: { agentId: agent.id, triggerName: "Weekly", triggerKind: "schedule" },
    },
  ]);
});

test("Stem's triggers are in the Audit as any agent's", async () => {
  const { context, harness } = await setup();
  const { agentId } = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context });
  const created = await call(router.triggers.create, { agentId, name: "My mornings", instructions: "Plan my day.", config: schedule }, { context });
  await call(router.triggers.update, { id: created.id, name: "My days" }, { context });
  await call(router.triggers.delete, { id: created.id }, { context });
  for (const [action, details] of [
    ["trigger.created", { triggerName: "My mornings" }],
    ["trigger.updated", { triggerName: "My days", fields: 1 }],
    ["trigger.deleted", { triggerName: "My days" }],
  ] as const)
    expect(await auditRows(context, action)).toEqual([
      {
        actor: { type: "user", userId: context.ownerId },
        workspaceId: context.workspaceId,
        resourceType: "trigger",
        resourceId: created.id,
        details: { agentId, triggerKind: "schedule", ...details },
      },
    ]);
});

test("refuses another workspace's agent and triggers", async () => {
  const { context, agent } = await setup();
  await context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await context.db.insert(organizations).values({ id: "org_other" });
  await context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await harnessIn(context.db, "ws_other", "user_other", "harness_other");
  await context.db
    .insert(agents)
    .values({ workspaceId: "ws_other", id: "agent_other", ownerId: "user_other", name: "Eve's", harnessId: "harness_other", systemPrompt: "" });
  const config = { kind: "manual", placement: "button" } as const;
  await expect(call(router.triggers.create, { agentId: "agent_other", name: "T", instructions: "Do it.", config }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  // Another workspace's trigger can't be read, changed or deleted either.
  await context.db
    .insert(triggers)
    .values({ id: "trigger_other", ownerId: "user_other", agentId: "agent_other", kind: "manual", name: "T", instructions: "Do it.", config });
  await expect(call(router.triggers.get, { id: "trigger_other" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.triggers.update, { id: "trigger_other", name: "Mine" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.triggers.delete, { id: "trigger_other" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.triggers.list, { agentId: "agent_other" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await call(router.triggers.list, { agentId: agent.id }, { context })).toEqual([]);
});

test("refuses a cron the schedule helpers refuse", async () => {
  const { context, agent } = await setup();
  await expect(
    call(
      router.triggers.create,
      { agentId: agent.id, name: "T", instructions: "Do it.", config: { kind: "schedule", cron: "H 9 * * *", timezone: "Europe/Paris" } },
      { context },
    ),
  ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Use numbers, not H." });
  await expect(
    call(
      router.triggers.create,
      { agentId: agent.id, name: "T", instructions: "Do it.", config: { kind: "schedule", cron: "0 9 * * *", timezone: "Mars/Olympus" } },
      { context },
    ),
  ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Unknown timezone." });
});

test("a schedule trigger gets its next fire and keeps it on rename", async () => {
  const { context, clock, agent } = await setup();
  const config = { kind: "schedule", cron: "0 10 * * *", timezone: "Europe/Paris" } as const;
  const created = await call(router.triggers.create, { agentId: agent.id, name: "Morning", instructions: "Do it.", config }, { context });
  // 08:00Z is 09:00 in Paris: the next 10:00 is one hour away.
  expect(created.nextFireAt).toEqual(new Date("2026-11-05T09:00:00Z"));

  clock.now = new Date("2026-11-05T08:30:00Z");
  const renamed = await call(router.triggers.update, { id: created.id, name: "Daily" }, { context });
  expect(renamed).toMatchObject({ name: "Daily", nextFireAt: created.nextFireAt, config });
  const [row] = await context.db.select().from(triggers);
  expect(row!.lastCheckedAt).toEqual(NOW);

  const moved = await call(router.triggers.update, { id: created.id, config: { ...config, cron: "0 12 * * *" } }, { context });
  expect(moved.nextFireAt).toEqual(new Date("2026-11-05T11:00:00Z"));
  const [after] = await context.db.select().from(triggers);
  expect(after!.lastCheckedAt).toEqual(clock.now);
});

test("pausing a schedule trigger keeps its times, and enabling it again starts from now", async () => {
  const { context, clock, agent } = await setup();
  const config = { kind: "schedule", cron: "0 10 * * *", timezone: "Europe/Paris" } as const;
  const created = await call(router.triggers.create, { agentId: agent.id, name: "Morning", instructions: "Do it.", config }, { context });
  const paused = await call(router.triggers.update, { id: created.id, enabled: false }, { context });
  expect(paused).toMatchObject({ enabled: false, nextFireAt: created.nextFireAt });

  // Two days later: the fires of the pause are not caught up.
  clock.now = new Date("2026-11-07T10:00:00Z");
  const resumed = await call(router.triggers.update, { id: created.id, enabled: true }, { context });
  expect(resumed.nextFireAt).toEqual(new Date("2026-11-08T09:00:00Z"));
  const [row] = await context.db.select().from(triggers);
  expect(row!.lastCheckedAt).toEqual(clock.now);
});

test("a trigger's kind can't change", async () => {
  const { context, agent } = await setup();
  const created = await call(
    router.triggers.create,
    { agentId: agent.id, name: "T", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await expect(
    call(router.triggers.update, { id: created.id, config: { kind: "schedule", cron: "0 9 * * *", timezone: "Europe/Paris" } }, { context }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("trigger names are required", async () => {
  const { context, agent } = await setup();
  await expect(
    call(router.triggers.create, { agentId: agent.id, name: "  ", config: { kind: "manual", placement: "chat" } }, { context }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("deleting an agent deletes its triggers", async () => {
  const { context, agent } = await setup();
  await call(router.triggers.create, { agentId: agent.id, name: "T", config: { kind: "manual", placement: "chat" } }, { context });
  await call(router.agents.delete, { id: agent.id }, { context });
  expect(await context.db.select().from(triggers)).toEqual([]);
});

test("a button or schedule trigger needs instructions; a chat doesn't", async () => {
  const { context, agent } = await setup();
  const create = (config: TriggerConfig, instructions?: string) =>
    call(router.triggers.create, { agentId: agent.id, name: "T", config, ...(instructions === undefined ? {} : { instructions }) }, { context });
  const refused = { code: "BAD_REQUEST", message: "Say what the agent does when this trigger fires.", data: { key: "triggers.instructionsNeeded" } };
  await expect(create({ kind: "manual", placement: "button" })).rejects.toMatchObject(refused);
  await expect(create({ kind: "schedule", cron: "0 9 * * *", timezone: "Europe/Paris" }, "  ")).rejects.toMatchObject(refused);
  const chat = await create({ kind: "manual", placement: "chat" });
  // Nor can an edit leave a button without any.
  await expect(call(router.triggers.update, { id: chat.id, config: { kind: "manual", placement: "button" } }, { context })).rejects.toMatchObject(refused);
  const button = await create({ kind: "manual", placement: "button" }, "Sort the mail.");
  await expect(call(router.triggers.update, { id: button.id, instructions: "" }, { context })).rejects.toMatchObject(refused);
});

test("a schedule trigger's cron is checked even when it is turned off", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Daily", instructions: "Work.", config: { kind: "schedule", cron: "0 9 * * *", timezone: "Europe/Paris" } },
    { context },
  );
  await expect(
    call(router.triggers.update, { id: trigger.id, enabled: false, config: { kind: "schedule", cron: "not a cron", timezone: "Europe/Paris" } }, { context }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("a trigger config's refinements answer with their own keyed message, not the generic one", async () => {
  const { context, agent } = await setup();
  const refuse = (config: unknown) => call(router.triggers.create, { agentId: agent.id, name: "T", instructions: "Do it.", config } as never, { context });
  const primitive = { kind: "primitive", tableId: "job", operations: ["updated"] };
  await expect(refuse(primitive)).rejects.toMatchObject({
    message: "These changes aren't ones of what the trigger watches.",
    data: { key: "triggers.invalid.operations" },
  });
  await expect(refuse({ ...primitive, operations: ["finished"], fields: ["f"] })).rejects.toMatchObject({
    message: "A Job has no fields.",
    data: { key: "triggers.invalid.noFields" },
  });
  const poll = { kind: "poll", toolId: "t", action: "a", idPath: "id", arguments: { big: "x".repeat(17 * 1024) } };
  await expect(refuse(poll)).rejects.toMatchObject({ message: "The arguments are larger than 16 KiB.", data: { key: "triggers.invalid.argumentsTooLarge" } });
});

test("triggers.create refuses interaction: Questions and Approvals start no Job", async () => {
  const { context, agent } = await setup();
  for (const operations of [["created"], ["answered", "expired"]]) {
    await expect(
      call(
        router.triggers.create,
        { agentId: agent.id, name: "Asked", instructions: "Help.", config: { kind: "primitive", tableId: "interaction", operations } } as never,
        { context },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
  expect(await call(router.triggers.list, { agentId: agent.id }, { context })).not.toContainEqual(expect.objectContaining({ name: "Asked" }));
});

test("a trigger on another workspace's table is refused", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  const table = await call(router.tables.create, { name: "Clients" }, { context });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  const config: TriggerConfig = { kind: "primitive", tableId: table.id, operations: ["created"] };
  await checkConfig(context.db, await requireAgent(context.db, context.workspaceId, agent.id, context), config);
  // The same person's table, in a sibling workspace.
  const sibling = (await secondWorkspace(context, "sibling")).b;
  const there = await call(router.tables.create, { name: "Clients" }, { context: sibling });
  await call(router.tables.setPrimitive, { id: there.id, primitive: true }, { context: sibling });
  await expect(
    checkConfig(context.db, await requireAgent(context.db, context.workspaceId, agent.id, context), { ...config, tableId: there.id }),
  ).rejects.toMatchObject({
    code: "NOT_FOUND",
    data: { key: "triggers.tableNotFound" },
  });
});

test("a trigger whose new Jobs a budget holds says so in the list, read at use", async () => {
  const { context, agent } = await setup();
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const listed = async () => (await call(router.triggers.list, { agentId: agent.id }, { context }))[0]!.waitingForBudget;
  expect(await listed()).toBe(false);
  // A day's budget of $0 for its agent: spent before any call.
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: { period: "day", cents: 0 } }, { context });
  expect(await listed()).toBe(true);
  expect((await call(router.triggers.get, { id: trigger.id }, { context })).waitingForBudget).toBe(true);
  await call(router.spending.setBudget, { scope: "agent", agentId: agent.id, budget: null }, { context });
  expect(await listed()).toBe(false);
});

// On PostgreSQL behind a pool only: PGlite's one connection never interleaves two transactions.
test.skipIf(!onPostgres)("deleting a trigger while its Jobs are stopped never deadlocks: both lock its runs in the engine's order", async () => {
  const { context, agent } = await setup();
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Sort", instructions: "Sort it.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const job = (id: string) =>
    context.db.insert(runs).values({
      id,
      workspaceId: context.workspaceId,
      ownerId: context.ownerId,
      source: "agent",
      version: 1,
      agentId: agent.id,
      triggerId: trigger.id,
      status: "running",
    });
  await job("run_a");
  await job("run_b");
  // The first by id written again: a scan of the table, as the delete's foreign key clears their trigger, meets it last.
  await context.db.update(runs).set({ agentName: "Clerk" }).where(eq(runs.id, "run_a"));
  // The order that deadlocked: the stop, held on the first run, waits for it; the delete took the second, then waits for the first.
  const results = await forced(
    context.db,
    (tx) => tx.select({ id: runs.id }).from(runs).where(eq(runs.id, "run_a")).for("no key update"),
    () => context.db.transaction((tx) => context.engine.stopRuns(tx, ["run_a", "run_b"], async () => [])),
    () => call(router.triggers.delete, { id: trigger.id }, { context }),
  );
  expect(results).toEqual([null, null]);
  expect(await context.db.select().from(triggers).where(eq(triggers.id, trigger.id))).toEqual([]);
});

// On PostgreSQL behind a pool only, as above. A plugin update that drops agent A and trigger X of
// agent B deletes them in one transaction: every run of both is locked in one sorted pass.
test.skipIf(!onPostgres)("deleting an agent with another agent's trigger while their Jobs are stopped never deadlocks", async () => {
  const { context, harness, agent: b } = await setup();
  const a = await call(router.agents.create, { name: "Sorter", harnessId: harness.id, systemPrompt: "" }, { context });
  const x = await call(
    router.triggers.create,
    { agentId: b.id, name: "Sort", instructions: "Sort it.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const job = (id: string, values: { agentId: string; triggerId?: string; status: "running" | "succeeded" }) =>
    context.db.insert(runs).values({ id, workspaceId: context.workspaceId, ownerId: context.ownerId, source: "agent", version: 1, ...values });
  // X's Job sorts before A's, which has ended: the deletions and the stop lock it all the same.
  await job("run_a", { agentId: b.id, triggerId: x.id, status: "running" });
  await job("run_b", { agentId: a.id, status: "succeeded" });
  // The order that deadlocked: the deletion, held on A's Job, waits for it; the stop took X's, then waits for A's.
  const results = await forced(
    context.db,
    (tx) => tx.select({ id: runs.id }).from(runs).where(eq(runs.id, "run_b")).for("no key update"),
    () =>
      context.db.transaction(async (tx) => {
        const out = await context.engine.deleteAgents(
          tx,
          { workspaceId: context.workspaceId, ownerId: context.ownerId, actor: { type: "user", userId: context.ownerId }, jobId: null },
          [a.id],
          [x.id],
        );
        await deleteTriggers(tx, context.workspaceId, [x.id]);
        return out;
      }),
    () => context.db.transaction((tx) => context.engine.stopRuns(tx, ["run_a", "run_b"], async () => [])),
  );
  expect(results).toEqual([null, null]);
  expect(await context.db.select().from(triggers).where(eq(triggers.id, x.id))).toEqual([]);
  expect(await context.db.select().from(agents).where(eq(agents.id, a.id))).toEqual([]);
  expect(await context.db.select({ id: runs.id, agentId: runs.agentId, triggerId: runs.triggerId }).from(runs).orderBy(runs.id)).toEqual([
    { id: "run_a", agentId: b.id, triggerId: null },
    { id: "run_b", agentId: null, triggerId: null },
  ]);
});

test("a person's trigger is made on unless they make it off; made off, a schedule fires once turned on", async () => {
  const { context, agent } = await setup();
  const config = { kind: "schedule" as const, cron: "0 8 * * *", timezone: "UTC" };
  const on = await call(router.triggers.create, { agentId: agent.id, name: "Morning", instructions: "Go.", config }, { context });
  expect(on.enabled).toBe(true);
  const off = await call(router.triggers.create, { agentId: agent.id, name: "Later", instructions: "Go.", config, enabled: false }, { context });
  expect(off).toMatchObject({ enabled: false, nextFireAt: new Date("2026-11-06T08:00:00Z") });
  expect(await call(router.triggers.update, { id: off.id, enabled: true }, { context })).toMatchObject({ enabled: true });
});
