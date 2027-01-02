import { call } from "@orpc/server";
import { asc, eq, inArray } from "drizzle-orm";
import { afterEach, expect, test } from "vitest";
import { audit, harnesses, runners, skillPackages, tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { asCli, failingAudit, ownerContext, runnerWithClis } from "../runners/test-support.ts";
import { startFakeMcp, type FakeMcp } from "../tools/test-server.ts";

const servers: FakeMcp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

type Context = Awaited<ReturnType<typeof ownerContext>>;

/** The rows of these actions: the resource, who, what, in the order they were made. */
const rows = async (context: Context, ...actions: (typeof audit.$inferSelect)["action"][]) =>
  (await context.db.select().from(audit).where(inArray(audit.action, actions)).orderBy(asc(audit.at), asc(audit.id))).map((r) => [
    r.action,
    r.resourceType,
    r.resourceId,
    r.ownerId,
    r.details,
  ]);

/** Runs `change` with the Audit row of `action` failing: it must be refused, and `held` must show nothing was left behind. */
async function rolledBack(context: Context, action: Parameters<typeof failingAudit>[1], change: () => Promise<unknown>, held: () => Promise<unknown>) {
  const before = await held();
  const failing = failingAudit(context.db, action);
  try {
    await expect(change()).rejects.toThrow(`${action} not written`);
  } finally {
    failing.mockRestore();
  }
  expect(await held()).toEqual(before);
}

async function harnessOn(context: Context) {
  const { runnerId } = await runnerWithClis(context);
  return {
    runnerId,
    harness: asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context })),
  };
}

test("a tool made or removed leaves a row with its name in the change's transaction, an HTTP one and a runner one", async () => {
  const context = await ownerContext();
  const server = await startFakeMcp([{ name: "echo" }], "streamable-http");
  servers.push(server);
  const input = { name: "Echo", url: server.url, transport: "streamable-http" as const, headers: {} };
  const held = async () => (await context.db.select({ id: tools.id }).from(tools)).length;
  await rolledBack(context, "tool.created", () => call(router.tools.create, input, { context }), held);
  const http = await call(router.tools.create, input, { context });
  const { runnerId } = await runnerWithClis(context);
  await context.db
    .update(runners)
    .set({ tools: ["fetch"] })
    .where(eq(runners.id, runnerId));
  const runnerInput = { kind: "runner" as const, name: "Fetch", runnerId, runnerTool: "fetch" };
  await rolledBack(context, "tool.created", () => call(router.tools.create, runnerInput, { context }), held);
  const runner = await call(router.tools.create, runnerInput, { context });
  await rolledBack(context, "tool.deleted", () => call(router.tools.delete, { id: http.id }, { context }), held);
  await call(router.tools.delete, { id: http.id }, { context });
  await call(router.tools.delete, { id: runner.id }, { context });
  expect(await rows(context, "tool.created", "tool.deleted")).toEqual([
    ["tool.created", "tool", http.id, context.ownerId, { toolName: "Echo" }],
    ["tool.created", "tool", runner.id, context.ownerId, { toolName: "Fetch" }],
    ["tool.deleted", "tool", http.id, context.ownerId, { toolName: "Echo" }],
    ["tool.deleted", "tool", runner.id, context.ownerId, { toolName: "Fetch" }],
  ]);
});

test("a skill made or removed leaves a row with its name in the change's transaction", async () => {
  const context = await ownerContext();
  const input = { name: "tidy", description: "Tidies a table.", instructions: "Tidy it.", requiredToolIds: [] };
  const held = async () => (await context.db.select({ id: skillPackages.id }).from(skillPackages)).length;
  await rolledBack(context, "skill.created", () => call(router.skills.create, input, { context }), held);
  const { packageId } = await call(router.skills.create, input, { context });
  await rolledBack(context, "skill.deleted", () => call(router.skills.delete, { packageId }, { context }), held);
  await call(router.skills.delete, { packageId }, { context });
  expect(await rows(context, "skill.created", "skill.deleted")).toEqual([
    ["skill.created", "skill", packageId, context.ownerId, { skillName: "tidy" }],
    ["skill.deleted", "skill", packageId, context.ownerId, { skillName: "tidy", access: "workspace" }],
  ]);
});

test("a harness made, given another limit or removed leaves a row in the change's transaction", async () => {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const input = { name: "Claude", runnerId, kind: "claude-code" as const, permissionMode: "default" as const };
  const held = async () => (await context.db.select({ id: harnesses.id, max: harnesses.maxWorking }).from(harnesses)).map((h) => h.max);
  await rolledBack(context, "harness.created", () => call(router.harnesses.create, input, { context }), held);
  const harness = await call(router.harnesses.create, input, { context });
  await rolledBack(context, "harness.updated", () => call(router.harnesses.setLimit, { id: harness.id, maxWorking: 2 }, { context }), held);
  await call(router.harnesses.setLimit, { id: harness.id, maxWorking: 2 }, { context });
  // The same limit again changes nothing and says nothing.
  await call(router.harnesses.setLimit, { id: harness.id, maxWorking: 2 }, { context });
  await rolledBack(context, "harness.deleted", () => call(router.harnesses.delete, { id: harness.id }, { context }), held);
  await call(router.harnesses.delete, { id: harness.id }, { context });
  expect(await rows(context, "harness.created", "harness.updated", "harness.deleted")).toEqual([
    ["harness.created", "harness", harness.id, context.ownerId, { harnessName: "Claude", harnessKind: "claude-code" }],
    ["harness.updated", "harness", harness.id, context.ownerId, { harnessKind: "claude-code", maxWorking: 2 }],
    ["harness.deleted", "harness", harness.id, context.ownerId, { harnessName: "Claude", harnessKind: "claude-code", access: "workspace" }],
  ]);
});

test("a harness an agent uses is not removed, and says nothing", async () => {
  const context = await ownerContext();
  const { harness } = await harnessOn(context);
  await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context });
  await expect(call(router.harnesses.delete, { id: harness.id }, { context })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await rows(context, "harness.deleted")).toEqual([]);
});
