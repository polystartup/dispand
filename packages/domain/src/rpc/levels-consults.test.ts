import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { runs } from "../db/schema.ts";
import { consultRights, pairProblem, setConsults } from "../agents/consults.ts";
import { consultProblem } from "../engine/consults.ts";
import { runnerWithClis, ownerContext, personContext } from "../runners/test-support.ts";
import { router } from "./router.ts";

test("levels › no Job consults an Assistant, another person's or its own person's", async () => {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const theirs = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context: owner });
  const pat = await personContext(owner, "pat", "member");
  const own = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context: pat });
  const agent = await call(
    router.agents.create,
    { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"], consultMode: "auto" },
    { context: pat },
  );
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: pat },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: pat });
  // Auto never lists a Stem; a Job made before that may: the engine still refuses at the call.
  const [run] = await owner.db.select({ snapshot: runs.snapshot }).from(runs).where(eq(runs.id, runId));
  const consults = [{ agentId: theirs.agentId }, { agentId: own.agentId }];
  await owner.db
    .update(runs)
    .set({ snapshot: { ...run!.snapshot!, consults } })
    .where(eq(runs.id, runId));
  expect(await consultProblem(owner.db, runId, theirs.agentId)).not.toBeNull();
  expect(await consultProblem(owner.db, runId, own.agentId)).not.toBeNull();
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
  expect((await consultRights(owner.db, builder.id)).map((a) => a.name)).toEqual(["Clerk"]);
  expect((await consultRights(owner.db, data.id)).map((a) => a.name)).toEqual([]);
  // Picked one by one, the same rule.
  for (const [asker, consulted, allowed] of [
    [stem.agentId, data.id, true],
    [builder.id, data.id, true],
    [data.id, builder.id, false],
  ] as const) {
    expect((await pairProblem(owner.db, owner.workspaceId, asker, consulted)) === null).toBe(allowed);
    const problem = await owner.db.transaction((tx) => setConsults(tx, owner.workspaceId, asker, [{ agentId: consulted }]));
    expect(problem === null).toBe(allowed);
  }
});
