import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { runs } from "../db/schema.ts";
import { consultRights, pairProblem, setConsults } from "../agents/consults.ts";
import { consultProblem } from "../engine/consults.ts";
import { runnerWithClis, ownerContext } from "../runners/test-support.ts";
import { router } from "./router.ts";

test("levels › a Job of an agent with `configure` consults Stem as any other, and no longer once its agent may not", async () => {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const stem = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context: owner });
  const agent = await call(
    router.agents.create,
    { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"], consultMode: "auto" },
    { context: owner },
  );
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: owner },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: owner });
  const [run] = await owner.db.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, runId));
  expect(run!.snapshot!.consults).toEqual([expect.objectContaining({ agentId: stem.agentId })]);
  expect(await consultProblem(owner.db, runId, stem.agentId)).toBeNull();
  await call(
    router.agents.update,
    { id: agent.id, name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["data"], consultMode: "auto" },
    { context: owner },
  );
  expect(await consultProblem(owner.db, runId, stem.agentId)).not.toBeNull();
});

test("levels › an agent with `configure`, Stem or another, consults agents on both sides; one without never consults one that has it", async () => {
  const owner = await ownerContext();
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "API", kind: "openai-compatible", baseUrl: "https://llm.test/v1", model: "m", systemPrompt: "" } as never,
    { context: owner },
  );
  const data = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"], consultMode: "auto" },
    { context: owner },
  );
  const builder = await call(
    router.agents.create,
    { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"], consultMode: "auto" },
    { context: owner },
  );
  const stem = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context: owner });
  expect((await consultRights(owner.db, stem.agentId)).map((a) => a.name)).toEqual(["Builder", "Clerk"]);
  expect((await consultRights(owner.db, builder.id)).map((a) => a.name)).toEqual(["Clerk", "Stem"]);
  expect((await consultRights(owner.db, data.id)).map((a) => a.name)).toEqual([]);
  // Picked one by one, the same rule.
  for (const [asker, consulted, allowed] of [
    [stem.agentId, data.id, true],
    [builder.id, data.id, true],
    [builder.id, stem.agentId, true],
    [data.id, builder.id, false],
    [data.id, stem.agentId, false],
  ] as const) {
    expect((await pairProblem(owner.db, owner.workspaceId, asker, consulted)) === null).toBe(allowed);
    const problem = await owner.db.transaction((tx) => setConsults(tx, owner.workspaceId, asker, [{ agentId: consulted }]));
    expect(problem === null).toBe(allowed);
  }
});
