import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { agents, organizations, triggers, user, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, harnessIn, ownerContext, secondWorkspace } from "../runners/test-support.ts";
import type { TriggerConfig } from "./model.ts";
import { checkConfig, requireAgent } from "./procedures.ts";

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
    overridden: [],
    agentId: agent.id,
    name: "Ask the clerk",
    kind: "manual",
    enabled: true,
    instructions: "",
    concurrency: "parallel",
    rateCap: 60,
    config: { kind: "manual", placement: "chat" },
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
  await checkConfig(context.db, await requireAgent(context.db, context.workspaceId, context.ownerId, agent.id), config);
  // The same person's table, in a sibling workspace.
  const sibling = (await secondWorkspace(context, "sibling")).b;
  const there = await call(router.tables.create, { name: "Clients" }, { context: sibling });
  await call(router.tables.setPrimitive, { id: there.id, primitive: true }, { context: sibling });
  await expect(
    checkConfig(context.db, await requireAgent(context.db, context.workspaceId, context.ownerId, agent.id), { ...config, tableId: there.id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "triggers.tableNotFound" } });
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
