import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { STEERED_START_PROTOCOL } from "@dispand/runner-protocol";
import { audit, pollItems, polls, runners, runs, triggerFires } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, ownerContext } from "../runners/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { isSteered } from "./steering.ts";

const NOW = new Date("2026-11-12T09:00:00Z");

/** An agent holding a mail tool whose read-only `list_mail` returns two items, and the owner's context on a fixed clock. */
async function setup() {
  const server = await startFakeMcp([
    {
      name: "list_mail",
      annotations: { readOnlyHint: true },
      call: () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              value: [
                { id: "m1", subject: "Invoice" },
                { id: "m2", subject: "Lunch" },
              ],
            }),
          },
        ],
      }),
    },
  ]);
  onTestFinished(() => server.close());
  const context = { ...(await ownerContext()), now: () => NOW };
  const tool = await call(router.tools.create, { name: "Mail", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const { runnerId } = await runnerWithClis(context);
  await context.db.update(runners).set({ protocolVersion: STEERED_START_PROTOCOL }).where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const clerk = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [tool.id] }, { context });
  const runOf = async (runId: string) => (await context.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
  return { context, tool, clerk, runOf, runnerId };
}

test("trying a schedule that is off starts one Job now, a trial, steered from its start, and leaves the trigger off and unfired", async () => {
  const { context, clerk, runOf } = await setup();
  const config = { kind: "schedule" as const, cron: "0 8 * * *", timezone: "UTC" };
  const trigger = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Morning", instructions: "File the mail.", config, enabled: false },
    { context },
  );
  expect(trigger.tryRefused).toBeNull();
  const { runId } = await call(router.jobs.try, { triggerId: trigger.id }, { context });
  const run = await runOf(runId);
  expect(run).toMatchObject({ ownerId: context.ownerId, triggerId: trigger.id, trigger: { type: "schedule", scheduledFor: NOW.toISOString(), trial: true } });
  expect(await isSteered(context.db, runId)).toBe(true);
  const [steered] = await context.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.action, "job.steered"), eq(audit.jobId, runId)));
  expect(steered!.details).toEqual({ reason: "trial" });
  expect(await context.db.select().from(triggerFires)).toEqual([]);
  expect((await call(router.triggers.get, { id: trigger.id }, { context })).enabled).toBe(false);
});

test("trying a poll starts one trial on an item a read finds now, the one picked or the first, and records no poll or item", async () => {
  const { context, clerk, tool, runOf } = await setup();
  const config = { kind: "poll" as const, toolId: tool.id, action: "list_mail", arguments: {}, itemsPath: "value", idPath: "id", interval: 300 };
  const trigger = await call(router.triggers.create, { agentId: clerk.id, name: "New mail", instructions: "Triage it.", config, enabled: false }, { context });
  const first = await call(router.jobs.try, { triggerId: trigger.id }, { context });
  expect((await runOf(first.runId)).trigger).toMatchObject({ type: "poll", itemId: "m1", trial: true, outputs: { item_id: "m1" } });
  const picked = await call(router.jobs.try, { triggerId: trigger.id, itemId: "m2" }, { context });
  expect((await runOf(picked.runId)).trigger).toMatchObject({ type: "poll", itemId: "m2", trial: true });
  await expect(call(router.jobs.try, { triggerId: trigger.id, itemId: "gone" }, { context })).rejects.toMatchObject({ data: { key: "jobs.tryNoItem" } });
  for (const table of [polls, pollItems]) expect(await context.db.select().from(table)).toEqual([]);
  const reads = await context.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "poll.run"));
  expect(reads.map((r) => r.details)).toEqual(Array(3).fill(expect.objectContaining({ triggerId: trigger.id, status: "tried", found: 2 })));
});

test("only a schedule or a poll can be tried", async () => {
  const { context, clerk } = await setup();
  const button = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Go", instructions: "Do it.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  expect(button).not.toHaveProperty("tryRefused");
  await expect(call(router.jobs.try, { triggerId: button.id }, { context })).rejects.toMatchObject({ data: { key: "jobs.tryKinds" } });
});

test("a runner too old for a steered start refuses a trial, and the trigger says why before anyone presses", async () => {
  const { context, clerk, runnerId } = await setup();
  await context.db
    .update(runners)
    .set({ protocolVersion: STEERED_START_PROTOCOL - 1 })
    .where(eq(runners.id, runnerId));
  const config = { kind: "schedule" as const, cron: "0 8 * * *", timezone: "UTC" };
  const trigger = await call(
    router.triggers.create,
    { agentId: clerk.id, name: "Morning", instructions: "File the mail.", config, enabled: false },
    { context },
  );
  expect(JSON.parse(trigger.tryRefused!)).toEqual({ key: "triggers.try.oldRunner" });
  await expect(call(router.jobs.try, { triggerId: trigger.id }, { context })).rejects.toMatchObject({ data: { key: "triggers.try.oldRunner" } });
  expect(await context.db.select().from(runs)).toEqual([]);
});
