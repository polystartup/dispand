import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { agents, runs, spendingCalls, stepRuns } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext } from "../runners/test-support.ts";

type Owner = Awaited<ReturnType<typeof ownerContext>>;

/** A recorded call of the owner's workspace, this month: `micros` on `model`, of `agent` (a person's Stem when `personId`). */
const call$ = (context: Owner, id: string, micros: number, over: Partial<typeof spendingCalls.$inferInsert> = {}) => ({
  id,
  workspaceId: context.workspaceId,
  at: new Date(),
  runId: "run_gone",
  stepRunId: "step_gone",
  model: "m",
  inputTokens: 100,
  cacheReadTokens: 10,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 5,
  costMicros: micros,
  ...over,
});

/** People of the owner's workspace, each a member, by id. */
async function people(owner: Owner, ...ids: string[]) {
  for (const id of ids) await personContext(owner, id, "member");
}

test("a member sees only their own Stem, and the Stem row's sum only once it covers three people besides the reader", async () => {
  const owner = await ownerContext();
  await people(owner, "mia", "max", "sam");
  const member = await personContext(owner, "lea", "member");
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_mia", 1_000_000, { personId: "mia", agentId: "stem_mia", agentName: "Stem" }),
      call$(owner, "c_max", 2_000_000, { personId: "max", agentId: "stem_max", agentName: "Stem" }),
      call$(owner, "c_lea", 4_000_000, { personId: "lea", agentId: "stem_lea", agentName: "Stem" }),
    ]);
  const read = async (context: Owner) => (await call(router.spending.month, undefined, { context })).stem;
  // Two people besides lea: their sum would give each away.
  expect(await read(member)).toEqual({ people: 3, total: null, own: { estimatedMicros: 4_000_000, subscriptionMicros: 0 } });
  // A third person's Stem spends: the sum covers three besides lea.
  await owner.db.insert(spendingCalls).values(call$(owner, "c_sam", 8_000_000, { personId: "sam", agentId: "stem_sam", agentName: "Stem" }));
  expect(await read(member)).toEqual({
    people: 4,
    total: { estimatedMicros: 15_000_000, subscriptionMicros: 0 },
    own: { estimatedMicros: 4_000_000, subscriptionMicros: 0 },
  });
  // The models' breakdown names no other person's Stem's model below three either.
  await owner.db.delete(spendingCalls);
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_mia", 1_000_000, { personId: "mia", model: "mias-pick" }),
      call$(owner, "c_lea", 4_000_000, { personId: "lea", model: "leas-pick" }),
    ]);
  expect((await call(router.spending.month, undefined, { context: member })).byModel.map((m) => m.model)).toEqual(["leas-pick"]);
});

test("a deleted agent's spend stays, under the name the ledger kept, with its triggers", async () => {
  const owner = await ownerContext();
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_1", 3_000_000, { agentId: "agent_gone", agentName: "Mail triage", triggerId: "trg_gone", triggerName: "New mail" }),
      call$(owner, "c_2", 1_000_000, { agentId: "agent_gone", agentName: "Mail triage" }),
      call$(owner, "c_3", 500_000, { agentId: "agent_gone", agentName: "Mail triage", planLogin: true }),
    ]);
  expect((await call(router.spending.month, undefined, { context: owner })).byAgent).toEqual([
    {
      agentId: "agent_gone",
      name: "Mail triage",
      deleted: true,
      spend: { estimatedMicros: 4_000_000, subscriptionMicros: 500_000 },
      triggers: [{ triggerId: "trg_gone", name: "New mail", deleted: true, spend: { estimatedMicros: 3_000_000, subscriptionMicros: 0 } }],
      other: { estimatedMicros: 1_000_000, subscriptionMicros: 500_000 },
    },
  ]);
});

test("models nobody priced come first, with their tokens and whether a plan login or a size estimate made them", async () => {
  const owner = await ownerContext();
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_1", 9_000_000, { model: "priced" }),
      call$(owner, "c_2", 1_000_000, { model: "custom", priceNotSet: true }),
      call$(owner, "c_3", 2_000_000, { model: "plan", planLogin: true, estimated: true }),
    ]);
  const byModel = (await call(router.spending.month, undefined, { context: owner })).byModel;
  expect(byModel.map((m) => [m.model, m.notSet])).toEqual([
    ["custom", true],
    ["priced", false],
    ["plan", false],
  ]);
  expect(byModel[2]).toMatchObject({ planLogin: true, sizeEstimated: true, inputTokens: 110, cachedTokens: 10, outputTokens: 5 });
});

test("the workspace's budget row and its limit per Job, with the Jobs paused at it", async () => {
  const owner = await ownerContext();
  await owner.db.insert(runs).values(
    ["run_1", "run_2"].map((id) => ({
      id,
      workspaceId: owner.workspaceId,
      ownerId: owner.ownerId,
      source: "agent" as const,
      version: 1,
      status: "running" as const,
    })),
  );
  await owner.db.insert(stepRuns).values([
    { id: "step_1", runId: "run_1", nodeId: "job", status: "running", pendingAction: { kind: "deliver", paused: "jobLimit" } as never },
    { id: "step_2", runId: "run_2", nodeId: "job", status: "running", pendingAction: { kind: "deliver", paused: "budget" } },
  ]);
  const read = await call(router.spending.month, undefined, { context: owner });
  expect(read.budgets).toEqual([
    { scope: "workspace", period: "month", spend: { estimatedMicros: 0, subscriptionMicros: 0 }, limitMicros: 50_000_000, reachedAt: null },
  ]);
  expect(read.jobLimits).toEqual([{ scope: "workspace", cents: 500, paused: 1 }]);
});

test("a Job's cost by kind and its limit, and another person's Stem's Job isn't returned", async () => {
  const owner = await ownerContext();
  const member = await personContext(owner, "mia", "member");
  const harnessId = await harness(owner);
  await owner.db.insert(agents).values([
    { id: "agent_writer", workspaceId: owner.workspaceId, ownerId: owner.ownerId, name: "Writer", harnessId, systemPrompt: "" },
    { id: "stem_mia", workspaceId: owner.workspaceId, ownerId: "mia", name: "Stem", harnessId, systemPrompt: "", builtIn: "assistant" },
  ]);
  await owner.db.insert(runs).values([
    { id: "run_job", workspaceId: owner.workspaceId, ownerId: owner.ownerId, source: "agent", agentId: "agent_writer", version: 1, status: "running" },
    { id: "run_stem", workspaceId: owner.workspaceId, ownerId: "mia", source: "agent", agentId: "stem_mia", version: 1, status: "running" },
  ]);
  await owner.db
    .insert(spendingCalls)
    .values([
      call$(owner, "c_1", 190_000, { runId: "run_job", stepRunId: "s_1" }),
      call$(owner, "c_2", 10_000, { runId: "run_job", stepRunId: "s_1", planLogin: true }),
      call$(owner, "c_3", 70_000, { runId: "run_stem", personId: "mia" }),
    ]);
  expect(await call(router.spending.job, { runId: "run_job" }, { context: member })).toEqual({
    spend: { estimatedMicros: 190_000, subscriptionMicros: 10_000 },
    limitCents: 500,
  });
  // Mia's Stem's Job is hers alone: its cost is named to her, with no limit per Job; to the owner, it isn't found.
  expect(await call(router.spending.job, { runId: "run_stem" }, { context: member })).toEqual({
    spend: { estimatedMicros: 70_000, subscriptionMicros: 0 },
    limitCents: null,
  });
  await expect(call(router.spending.job, { runId: "run_stem" }, { context: owner })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

/** A cloud harness of the owner's workspace, for an agent row. */
async function harness(context: Owner) {
  const made = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context },
  );
  return made.id;
}
