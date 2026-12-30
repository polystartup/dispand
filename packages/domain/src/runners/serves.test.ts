import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { harnesses, runners, runs, stepRuns, triggers } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { ownWork } from "./grants.ts";
import { servedFor, servedForFacts, serves, servesNow } from "./serves.ts";
import { asCli, harnessIn, ownerContext, personContext, runnerWithClis } from "./test-support.ts";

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
  return { context, runnerId, harnessId: harness.id, agentId: agent.id, triggerId: trigger.id, job };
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
  await expect(
    call(
      router.agents.create,
      {
        name: "Tags",
        harnessId: (await harnessIn(db, context.workspaceId, context.ownerId, "harness_open")).harnessId,
        systemPrompt: "Hi.",
        modelRule: { v: 1, harness: [harnessId] } as never,
      },
      { context },
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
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
  const { context, agentId, triggerId: button, job } = await setup();
  // A Job not made yet (a Take next list's next one) is its owner's own only of their private trigger whose private use holds.
  const next = {
    source: "agent",
    cause: null,
    trigger: { type: "event", eventId: "", outputs: {} },
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    triggerId: button,
    workflowId: null,
  } as const;
  expect(await servedForFacts(context.db, next)).toBeNull();
  await context.db.update(triggers).set({ access: "private", privateOpenedBy: context.ownerId }).where(eq(triggers.id, button));
  expect(await servedForFacts(context.db, next)).toBe(context.ownerId);
  expect(await servedForFacts(context.db, { ...next, ownerId: "mia" })).toBeNull();
  // A Job of their private trigger is theirs, opened for a private account on a tool or not; of a Workspace one, opened so, it isn't.
  await context.db.update(triggers).set({ privateOpenedBy: null }).where(eq(triggers.id, button));
  expect(await servedFor(context.db, (await job()).runId)).toBe(context.ownerId);
  await context.db.update(triggers).set({ access: "workspace", privateOpenedBy: context.ownerId }).where(eq(triggers.id, button));
  const opened = (await job()).runId;
  expect(await ownWork(context.db, opened)).toMatchObject({ person: context.ownerId, trigger: "workspace" });
  expect(await servedFor(context.db, opened)).toBeNull();
  await context.db.update(triggers).set({ access: "workspace", privateOpenedBy: null }).where(eq(triggers.id, button));
  const { triggerId } = await call(router.agents.chat, { agentId }, { context });
  const { runId: chatId } = await call(router.jobs.start, { triggerId }, { context });
  expect(await servedFor(context.db, chatId)).toBe(context.ownerId);
  expect(await servedFor(context.db, (await job()).runId)).toBeNull();
  expect(await servedFor(context.db, undefined)).toBeNull();
  // Stem's own chat is nobody's: it works for everyone.
  const { agentId: stem } = await call(router.agents.ensureAssistant, {}, { context });
  const { triggerId: stemChat } = await call(router.agents.chat, { agentId: stem }, { context });
  expect(await servedFor(context.db, (await call(router.jobs.start, { triggerId: stemChat }, { context })).runId)).toBeNull();
  const mine = { access: "private", ownerId: context.ownerId };
  expect([serves(mine, context.ownerId), serves(mine, "mia"), serves(mine, null), serves({ access: "workspace", ownerId: "mia" }, null)]).toEqual([
    true,
    false,
    false,
    true,
  ]);
});

test("a session's harness is read again at each use: a conversation shared since is nobody's own work", async () => {
  const { context, runnerId, harnessId, agentId } = await setup();
  const { db } = context;
  await db.update(harnesses).set({ access: "private" }).where(eq(harnesses.id, harnessId));
  const { triggerId } = await call(router.agents.chat, { agentId }, { context });
  const { runId } = await call(router.jobs.start, { triggerId }, { context });
  const on = { id: harnessId, runnerId };
  expect(await servesNow(db, runId, on)).toBe(true);
  await db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, runId));
  expect(await servesNow(db, runId, on)).toBe(false);
  // A Private runner the same; a harness since deleted is no harness's to refuse.
  await db.update(harnesses).set({ access: "workspace" }).where(eq(harnesses.id, harnessId));
  await db.update(runners).set({ access: "private" }).where(eq(runners.id, runnerId));
  expect(await servesNow(db, runId, on)).toBe(false);
  expect(await servesNow(db, runId, null)).toBe(true);
});

test("Stem goes only on a harness and runner that serve everyone's work; a model list only from one the caller may use", async () => {
  const { context, runnerId, harnessId } = await setup();
  const { db } = context;
  const mia = await personContext(context, "mia2", "member");
  await db.update(runners).set({ access: "private" }).where(eq(runners.id, runnerId));
  await expect(call(router.agents.ensureAssistant, { harnessId }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await db.update(runners).set({ access: "workspace" }).where(eq(runners.id, runnerId));
  const { agentId: stemId } = await call(router.agents.ensureAssistant, { harnessId }, { context });
  await db.update(harnesses).set({ access: "private" }).where(eq(harnesses.id, harnessId));
  const { id: _id, ...fields } = await call(router.agents.get, { id: stemId }, { context });
  await expect(call(router.agents.update, { id: stemId, name: fields.name, harnessId, systemPrompt: fields.systemPrompt }, { context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(call(router.harnesses.models, { harnessId }, { context: mia })).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Nor through its rule: a Workspace harness to fall back on, and only the owner's Private one named.
  const open = (await harnessIn(db, context.workspaceId, context.ownerId, "harness_open")).harnessId;
  await expect(
    call(
      router.agents.update,
      { id: stemId, name: fields.name, harnessId: open, systemPrompt: fields.systemPrompt, modelRule: { v: 1, harness: [harnessId] } as never },
      { context },
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  // A Workspace harness on someone else's Private runner is put on no agent of another's.
  await db.update(harnesses).set({ access: "workspace" }).where(eq(harnesses.id, harnessId));
  await db.update(runners).set({ access: "private", ownerId: "mia2" }).where(eq(runners.id, runnerId));
  await expect(call(router.agents.create, { name: "Other", harnessId, systemPrompt: "Hi." }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});
