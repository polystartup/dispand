import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { spendingCalls } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis, stemOf } from "../runners/test-support.ts";
import type { Bundle } from "./bundles.ts";
import { callPlatformTool, type JobIdentity, toolsOf } from "./call.ts";

// Agents with `configure` read what the workspace may spend and has spent, as Settings › Spending
// shows it, and never change it. A person's Stem's spend is told apart to that person's own Stem
// only: any other agent's Job is read by the workspace, so it reads every Stem folded.

const READS = ["spending_agent", "spending_job", "spending_month", "spending_trigger"];

/**
 * Mia manages the workspace and Lea is a member, each with their Stem's chat going. Mia started
 * Builder (`configure`) and Clerk (`data` only). This month, each Stem and Builder spent.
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
  const miaStem = await stemOf(mia, harness.id);
  const leaStem = await stemOf(lea, harness.id);
  const stems = {
    mia: { ...miaStem, job: await start(mia, "mia", miaStem.triggerId, miaStem.agentId) },
    lea: { ...leaStem, job: await start(lea, "lea", leaStem.triggerId, leaStem.agentId) },
  };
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
      spent("c_mia", 1_000_000, { personId: "mia", stem: true, agentId: stems.mia.agentId, agentName: "Stem", runId: stems.mia.job.runId, model: "mias-pick" }),
      spent("c_lea", 2_000_000, { personId: "lea", stem: true, agentId: stems.lea.agentId, agentName: "Stem", runId: stems.lea.job.runId, model: "leas-pick" }),
      spent("c_builder", 3_000_000, { agentId: builder.agentId, agentName: "Builder", runId: builder.runId }),
    ]);
  const tool = (as: JobIdentity, name: string, input: unknown = {}) => callPlatformTool(owner, as, name, input);
  return { owner, stems, builder, clerk, tool };
}

const NOT_FOUND = { ok: false, error: "Not found" };

test("tool › offered with configure, refused without", async () => {
  const s = await setup();
  const names = async (job: JobIdentity) => (await toolsOf(s.owner.db, job)).map((t) => t.name).filter((n) => READS.includes(n));
  expect((await names(s.builder)).sort()).toEqual(READS);
  expect((await names(s.stems.mia.job)).sort()).toEqual(READS);
  expect(await names(s.clerk)).toEqual([]);
  for (const name of READS) expect(await s.tool(s.clerk, name, {}), name).toMatchObject({ ok: false, error: `This agent may not use ${name}` });
  // What it reads: this month, by agent.
  expect(await s.tool(s.builder, "spending_month")).toMatchObject({
    ok: true,
    output: { byAgent: [{ agentId: s.builder.agentId, name: "Builder", spend: { estimatedMicros: 3_000_000, subscriptionMicros: 0 } }] },
  });
  expect(await s.tool(s.builder, "spending_job", { runId: s.builder.runId })).toMatchObject({
    ok: true,
    output: { spend: { estimatedMicros: 3_000_000, subscriptionMicros: 0 } },
  });
});

test("tool › folds another person's Stem, but for what one of its Jobs cost", async () => {
  const s = await setup();
  // Builder's Job is the workspace's to read: it tells no person's Stem apart, not even Mia's, who started it.
  const builderMonth = await s.tool(s.builder, "spending_month");
  expect(builderMonth).toMatchObject({ ok: true, output: { stem: { people: 2, total: null, own: null } } });
  const builderModels = (builderMonth as { output: { byModel: { model: string }[] } }).output.byModel.map((m) => m.model);
  expect(builderModels).toEqual(["m"]);
  for (const [stem, estimatedMicros] of [
    [s.stems.mia, 1_000_000],
    [s.stems.lea, 2_000_000],
  ] as const) {
    expect(await s.tool(s.builder, "spending_agent", { agentId: stem.agentId })).toEqual(NOT_FOUND);
    expect(await s.tool(s.builder, "spending_trigger", { triggerId: stem.triggerId })).toEqual(NOT_FOUND);
    // Its Job is the workspace's to read, its cost with it.
    expect(await s.tool(s.builder, "spending_job", { runId: stem.job.runId })).toMatchObject({
      ok: true,
      output: { spend: { estimatedMicros, subscriptionMicros: 0 } },
    });
  }
  // Among the limits on the workspace's work, every Stem's budget is only "another limit".
  const builderAgent = await s.tool(s.builder, "spending_agent", { agentId: s.builder.agentId });
  expect(builderAgent).toMatchObject({ ok: true });
  expect(JSON.stringify(builderAgent)).not.toContain('"scope":"stem"');

  // Mia's own Stem reads hers, and Lea's only folded.
  const stemMonth = await s.tool(s.stems.mia.job, "spending_month");
  expect(stemMonth).toMatchObject({ ok: true, output: { stem: { people: 2, total: null, own: { estimatedMicros: 1_000_000, subscriptionMicros: 0 } } } });
  const stemModels = (stemMonth as { output: { byModel: { model: string }[] } }).output.byModel.map((m) => m.model).sort();
  expect(stemModels).toEqual(["m", "mias-pick"]);
  expect(await s.tool(s.stems.mia.job, "spending_agent", { agentId: s.stems.mia.agentId })).toMatchObject({
    ok: true,
    output: { budget: { period: "day", cents: 500 } },
  });
  expect(await s.tool(s.stems.mia.job, "spending_job", { runId: s.stems.mia.job.runId })).toMatchObject({
    ok: true,
    output: { spend: { estimatedMicros: 1_000_000, subscriptionMicros: 0 } },
  });
  expect(await s.tool(s.stems.mia.job, "spending_agent", { agentId: s.stems.lea.agentId })).toEqual(NOT_FOUND);
  expect(await s.tool(s.stems.mia.job, "spending_trigger", { triggerId: s.stems.lea.triggerId })).toEqual(NOT_FOUND);
  expect(await s.tool(s.stems.mia.job, "spending_job", { runId: s.stems.lea.job.runId })).toMatchObject({
    ok: true,
    output: { spend: { estimatedMicros: 2_000_000, subscriptionMicros: 0 } },
  });
  expect(JSON.stringify(stemMonth)).not.toContain("leas-pick");
});

test("tool › it can't be listed in a proposal", async () => {
  const s = await setup();
  for (const as of [s.builder, s.stems.mia.job])
    for (const name of READS)
      expect(
        await s.tool(as, "propose", { outcome: "Set it up", difference: "It works once approved.", items: [{ tool: name, input: {} }] }),
        name,
      ).toMatchObject({
        ok: false,
        error: expect.stringContaining(`${name} is not a write you can propose`),
      });
});
