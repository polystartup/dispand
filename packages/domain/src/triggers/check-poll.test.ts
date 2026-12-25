import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { audit, pollItems, polls, runs, triggers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, ownerContext } from "../runners/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { CHECK_SINCE_MS } from "./procedures.ts";

const NOW = new Date("2026-11-12T09:00:00Z");

/** A mailbox behind a fake tool's read-only `list_mail`, recording each call's arguments, and an agent holding it. */
async function setup() {
  const calls: Record<string, unknown>[] = [];
  const mailbox = [{ id: "m1", subject: "Invoice 12" }, { id: "m2", subject: "Lunch?" }, { subject: "no id" }];
  const server = await startFakeMcp([
    {
      name: "list_mail",
      annotations: { readOnlyHint: true },
      call: (args) => {
        calls.push(args);
        return { content: [{ type: "text", text: JSON.stringify({ value: mailbox }) }] };
      },
    },
    { name: "send", call: () => ({ content: [{ type: "text", text: "sent" }] }) },
  ]);
  onTestFinished(() => server.close());
  const context = { ...(await ownerContext()), now: () => NOW };
  const tool = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [tool.id] }, { context });
  const config = {
    kind: "poll" as const,
    toolId: tool.id,
    action: "list_mail",
    arguments: { filter: "receivedDateTime gt {{lastPoll}}" },
    itemsPath: "value",
    idPath: "id",
    interval: 300,
  };
  return { context, calls, tool, clerk, config };
}

test("a check calls the action once for items since a day ago, says what it found and shows one item, and records only counts", async () => {
  const { context, calls, clerk, config } = await setup();
  const checked = await call(router.triggers.checkPoll, { agentId: clerk.id, config }, { context });
  const since = new Date(NOW.getTime() - CHECK_SINCE_MS);
  expect(checked).toEqual({
    since,
    ok: true,
    found: 2,
    noId: 1,
    tooLarge: 0,
    more: false,
    item: JSON.stringify({ id: "m1", subject: "Invoice 12" }),
    itemId: "m1",
  });
  expect(calls).toEqual([{ filter: `receivedDateTime gt ${since.toISOString()}` }]);
  // Nothing stored: no trigger, no poll, no item, no Job.
  for (const table of [triggers, polls, pollItems, runs]) expect(await context.db.select().from(table)).toEqual([]);
  const [row] = await context.db.select().from(audit).where(eq(audit.action, "poll.run"));
  expect(row).toMatchObject({ result: "ok", resourceType: "agent", resourceId: clerk.id });
  expect(row!.details).toEqual({ agentId: clerk.id, toolId: config.toolId, action: "list_mail", status: "checked", found: 2 });
});

test("a check says what is wrong: no list where the items should be, an action polls may not read", async () => {
  const { context, clerk, config } = await setup();
  expect(await call(router.triggers.checkPoll, { agentId: clerk.id, config: { ...config, itemsPath: "items" } }, { context })).toMatchObject({
    ok: false,
    message: expect.stringContaining("tools.poll.noList"),
  });
  // A continuation the result doesn't fit (its token a list, not text): every real poll would fail on it.
  expect(
    await call(router.triggers.checkPoll, { agentId: clerk.id, config: { ...config, continuation: { path: "value", argument: "page" } } }, { context }),
  ).toMatchObject({ ok: false, message: expect.stringContaining("tools.poll.nextNotText") });
  const refused = await call(router.triggers.checkPoll, { agentId: clerk.id, config: { ...config, action: "send" } }, { context });
  expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("tools.poll.notReadable") });
});

test("a person's checks are limited to ten every ten minutes", async () => {
  const { context, clerk, config } = await setup();
  for (let i = 0; i < 10; i++) await call(router.triggers.checkPoll, { agentId: clerk.id, config: { ...config, itemsPath: "x" } }, { context });
  await expect(call(router.triggers.checkPoll, { agentId: clerk.id, config }, { context })).rejects.toMatchObject({
    code: "TOO_MANY_REQUESTS",
    data: { key: "triggers.checkThrottled" },
  });
});

test("a check names a trigger only when it is this agent's poll trigger, and records no tool id the workspace doesn't have", async () => {
  const { context, clerk, config } = await setup();
  const other = await call(router.agents.create, { name: "Other", harnessId: clerk.harnessId, systemPrompt: "" }, { context });
  const button = await call(
    router.triggers.create,
    { agentId: other.id, name: "Go", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await expect(call(router.triggers.checkPoll, { agentId: clerk.id, triggerId: button.id, config }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // This agent's trigger that isn't a poll isn't named either.
  const own = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Press", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  await expect(call(router.triggers.checkPoll, { agentId: clerk.id, triggerId: own.id, config }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await call(router.triggers.checkPoll, { agentId: clerk.id, config: { ...config, toolId: "" } }, { context })).toMatchObject({ ok: false });
  const [row] = await context.db.select().from(audit).where(eq(audit.action, "poll.run"));
  expect(row!.details).toEqual({ agentId: clerk.id, status: "checked", found: 0 });
});

test("a check of this agent's poll trigger is recorded on the trigger, and leaves its baseline alone", async () => {
  const { context, clerk, config } = await setup();
  const poll = await call(router.triggers.create, { agentId: clerk.id, name: "Mail", instructions: "Read it.", config }, { context });
  expect(await call(router.triggers.checkPoll, { agentId: clerk.id, triggerId: poll.id, config }, { context })).toMatchObject({ ok: true, found: 2 });
  expect(await context.db.select().from(pollItems)).toEqual([]);
  const [row] = await context.db.select().from(audit).where(eq(audit.action, "poll.run"));
  expect(row).toMatchObject({ result: "ok", resourceType: "trigger", resourceId: poll.id });
  expect(row!.details).toEqual({ agentId: clerk.id, triggerId: poll.id, toolId: config.toolId, action: "list_mail", status: "checked", found: 2 });
});
