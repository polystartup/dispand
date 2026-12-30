import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { harnesses, runners, stepRuns } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { servedFor, serves } from "./serves.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "./test-support.ts";

// A Private runner or harness serves only its owner's own work (`ownWork`); a Workspace one anyone's.

async function setup() {
  const context = await ownerContext();
  await personContext(context, "mia", "member");
  const { runnerId } = await runnerWithClis(context, "Desk");
  await context.db
    .update(runners)
    .set({ clis: { claude: "2.1.248", modelKeys: ["anthropic"] } })
    .where(eq(runners.id, runnerId));
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "Be brief." }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Sort the mail.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const engine = new Engine(context.db, new FakeAdapter(), undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  /** A Job the owner started by hand, nobody's own work, and its step once it went as far as it could. */
  const job = async () => {
    const runId = await context.db.transaction((tx) =>
      engine.createJob(tx, {
        ownerId: context.ownerId,
        agentId: agent.id,
        triggerId: trigger.id,
        cause: { kind: "user", depth: 0 },
        firing: { type: "manual" },
      }),
    );
    await engine.continueRun(runId);
    const [step] = await context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
    return { runId, step: step! };
  };
  return { context, runnerId, harnessId: harness.id, agentId: agent.id, job };
}

test("a Private harness or runner serves none of the work that isn't its owner's own, and says what to do", async () => {
  const { context, runnerId, harnessId, job } = await setup();
  const { db } = context;
  expect((await job()).step.status).toBe("running");
  await db.update(harnesses).set({ access: "private", ownerId: "mia" }).where(eq(harnesses.id, harnessId));
  const onKey = await job();
  expect(onKey.step).toMatchObject({ status: "failed" });
  expect(onKey.step.error).toContain("engine.fail.notServed");
  // Nor is it put on an agent by anyone but its owner.
  await expect(call(router.agents.create, { name: "Other", harnessId, systemPrompt: "Hi." }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Its own owner's, as a Job nobody's own work, neither.
  await db.update(harnesses).set({ ownerId: context.ownerId }).where(eq(harnesses.id, harnessId));
  expect((await job()).step.error).toContain("engine.fail.notServed");
  await db.update(harnesses).set({ access: "workspace" }).where(eq(harnesses.id, harnessId));
  await db.update(runners).set({ access: "private", ownerId: "mia" }).where(eq(runners.id, runnerId));
  expect((await job()).step.error).toContain("engine.fail.notServed");
  await db.update(runners).set({ access: "workspace" }).where(eq(runners.id, runnerId));
  expect((await job()).step.status).toBe("running");
});

test("whose own work a run is: their own conversation's, not a Job started by hand", async () => {
  const { context, agentId, job } = await setup();
  const { triggerId } = await call(router.agents.chat, { agentId }, { context });
  const { runId: chatId } = await call(router.jobs.start, { triggerId }, { context });
  expect(await servedFor(context.db, chatId)).toBe(context.ownerId);
  expect(await servedFor(context.db, (await job()).runId)).toBeNull();
  expect(await servedFor(context.db, undefined)).toBeNull();
  const mine = { access: "private", ownerId: context.ownerId };
  expect([serves(mine, context.ownerId), serves(mine, "mia"), serves(mine, null), serves({ access: "workspace", ownerId: "mia" }, null)]).toEqual([
    true,
    false,
    false,
    true,
  ]);
});
