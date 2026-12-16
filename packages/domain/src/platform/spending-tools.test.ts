import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { spendingCalls } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import type { Bundle } from "./bundles.ts";
import { callPlatformTool, type JobIdentity, toolsOf } from "./call.ts";

// Agents with `configure` read what the workspace may spend and has spent, as Settings › Spending
// shows it, and never change it. Stem's spend is any agent's; what one person's chat cost, only
// that person's own chats read.

const READS = ["spending_agent", "spending_job", "spending_month", "spending_trigger"];

/**
 * Mia manages the workspace and Lea is a member, each with a chat with Stem going. Mia started
 * Builder (`configure`) and Clerk (`data` only). This month, each chat and Builder spent.
 */
async function setup() {
  const owner = await ownerContext();
  const mia = await personContext(owner, "mia", "manager");
  const lea = await personContext(owner, "lea", "member");
  const { runnerId } = await runnerWithClis(owner);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner }));
  const start = async (context: typeof mia, ownerId: string, triggerId: string, agentId: string): Promise<JobIdentity> => ({
    runId: (await call(router.jobs.start, { triggerId }, { context })).runId,
    ownerId,
    workspaceId: owner.workspaceId,
    agentId,
  });
  const agent = async (name: string, bundles: Bundle[]) => {
    const made = await call(router.agents.create, { name, harnessId: harness.id, systemPrompt: "", bundles }, { context: mia });
    const trigger = await call(
      router.triggers.create,
      { agentId: made.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
      { context: mia },
    );
    return start(mia, "mia", trigger.id, made.id);
  };
  const stem = await stemOf(mia, harness.id);
  /** Each person's chat with Stem. */
  const chats = { mia: await start(mia, "mia", stem.triggerId, stem.agentId), lea: await start(lea, "lea", stem.triggerId, stem.agentId) };
  const builder = await agent("Builder", ["configure"]);
  const clerk = await agent("Clerk", ["data"]);
  const spent = (id: string, micros: number, over: Partial<typeof spendingCalls.$inferInsert>) => ({
    id,
    workspaceId: owner.workspaceId,
    at: new Date(),
    runId: "run_gone",
    stepRunId: "step_gone",
    model: "m",
    inputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 5,
    costMicros: micros,
    ...over,
  });
  await owner.db
    .insert(spendingCalls)
    .values([
      spent("c_mia", 1_000_000, { agentId: stem.agentId, agentName: "Stem", runId: chats.mia.runId, model: "mias-pick" }),
      spent("c_lea", 2_000_000, { agentId: stem.agentId, agentName: "Stem", runId: chats.lea.runId, model: "leas-pick" }),
      spent("c_builder", 3_000_000, { agentId: builder.agentId, agentName: "Builder", runId: builder.runId }),
    ]);
  const tool = (as: JobIdentity, name: string, input: unknown = {}) => callPlatformTool(owner, as, name, input);
  return { owner, stem, chats, builder, clerk, tool };
}

const NOT_FOUND = { ok: false, error: "Not found" };

test("tool › offered with configure, refused without", async () => {
  const s = await setup();
  const names = async (job: JobIdentity) => (await toolsOf(s.owner.db, job)).map((t) => t.name).filter((n) => READS.includes(n));
  expect((await names(s.builder)).sort()).toEqual(READS);
  expect((await names(s.chats.mia)).sort()).toEqual(READS);
  expect(await names(s.clerk)).toEqual([]);
  for (const name of READS) expect(await s.tool(s.clerk, name, {}), name).toMatchObject({ ok: false, error: `This agent may not use ${name}` });
  // What it reads: this month, by agent.
  expect(await s.tool(s.builder, "spending_month")).toMatchObject({
    ok: true,
    output: {
      byAgent: expect.arrayContaining([
        expect.objectContaining({ agentId: s.builder.agentId, name: "Builder", spend: { estimatedMicros: 3_000_000, subscriptionMicros: 0 } }),
      ]),
    },
  });
  expect(await s.tool(s.builder, "spending_job", { runId: s.builder.runId })).toMatchObject({
    ok: true,
    output: { spend: { estimatedMicros: 3_000_000, subscriptionMicros: 0 } },
  });
});

test("tool › gives Stem's spend as any agent's, to every reader, and what a person's chat with it cost to that person's own chats alone", async () => {
  const s = await setup();
  for (const as of [s.builder, s.chats.mia]) {
    const month = await s.tool(as, "spending_month");
    expect(month).toMatchObject({
      ok: true,
      output: {
        byAgent: expect.arrayContaining([expect.objectContaining({ agentId: s.stem.agentId, spend: { estimatedMicros: 3_000_000, subscriptionMicros: 0 } })]),
      },
    });
    const { byModel } = (month as { output: { byModel: { model: string }[] } }).output;
    expect(byModel.map((m) => m.model).sort()).toEqual(["leas-pick", "m", "mias-pick"]);
    expect(await s.tool(as, "spending_agent", { agentId: s.stem.agentId })).toMatchObject({ ok: true, output: { budget: { period: "day", cents: 500 } } });
    expect(await s.tool(as, "spending_trigger", { triggerId: s.stem.triggerId })).toMatchObject({ ok: true });
    expect(await s.tool(as, "spending_job", { runId: s.chats.lea.runId })).toEqual(NOT_FOUND);
  }
  expect(await s.tool(s.builder, "spending_job", { runId: s.chats.mia.runId })).toEqual(NOT_FOUND);
  expect(await s.tool(s.chats.mia, "spending_job", { runId: s.chats.mia.runId })).toMatchObject({
    ok: true,
    output: { spend: { estimatedMicros: 1_000_000, subscriptionMicros: 0 } },
  });
});

test("tool › it can't be listed in a proposal", async () => {
  const s = await setup();
  for (const as of [s.builder, s.chats.mia])
    for (const name of READS)
      expect(
        await s.tool(as, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [{ tool: name, input: {} }] }),
        name,
      ).toMatchObject({
        ok: false,
        error: expect.stringContaining(`${name} is not a write you can propose`),
      });
});
