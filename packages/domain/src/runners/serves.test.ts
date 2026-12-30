import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { agents, harnesses, runLimits, runners, runs, stepRuns, triggers } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { JOB_STEP } from "../engine/job-def.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { ownWork, type RunFacts } from "./grants.ts";
import { heldWhereItRuns, holdsRun, servedFor, serveProblem, serves } from "./serves.ts";
import { jobOfToken, jobTokenOf } from "../platform/token.ts";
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
  const adapter = new FakeAdapter();
  const engine = new Engine(context.db, adapter, undefined, undefined, undefined, context.secrets);
  onTestFinished(() => engine.stop());
  /** A Job the owner started by hand, nobody's own work, and its step once it went as far as it could. */
  const job = async (before?: (runId: string) => Promise<unknown>) => {
    const runId = await context.db.transaction((tx) =>
      engine.createJob(tx, {
        ownerId: context.ownerId,
        agentId: agent.id,
        triggerId: trigger.id,
        cause: { kind: "user", depth: 0 },
        firing: { type: "manual" },
      }),
    );
    await before?.(runId);
    await engine.continueRun(runId);
    const [step] = await context.db
      .select()
      .from(stepRuns)
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
    return { runId, step: step! };
  };
  return { context, engine, adapter, runnerId, harnessId: harness.id, agentId: agent.id, triggerId: trigger.id, job };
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

test("whose own work a run is, for a Private runner or harness: one answer, case by case", async () => {
  const { context, agentId, triggerId: button, job } = await setup();
  const { db, ownerId } = context;
  const setButton = (values: Partial<typeof triggers.$inferInsert>) => db.update(triggers).set(values).where(eq(triggers.id, button));
  const chatWith = async (agent: string) => {
    const { triggerId } = await call(router.agents.chat, { agentId: agent }, { context });
    return (await call(router.jobs.start, { triggerId }, { context })).runId;
  };
  /** The facts of a Take next list's next Job on the button, not made yet. */
  const next = (person: string) =>
    ({
      source: "agent",
      cause: null,
      trigger: { type: "event", eventId: "", outputs: {} },
      ownerId: person,
      workspaceId: context.workspaceId,
      triggerId: button,
      workflowId: null,
    }) as const;
  const { agentId: stem } = await call(router.agents.ensureAssistant, {}, { context });
  const cases: [string, () => Promise<string | RunFacts | undefined>, string | null][] = [
    ["their own chat", () => chatWith(agentId), ownerId],
    [
      "their chat, shared",
      async () => {
        const id = await chatWith(agentId);
        await db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, id));
        return id;
      },
      null,
    ],
    [
      "a consult from their own chat",
      async () => {
        const asker = await chatWith(agentId);
        const id = `run_consult_${asker}`;
        await db.insert(runs).values({
          ...{ id, workspaceId: context.workspaceId, version: 0, status: "running", source: "agent", ownerId, conversationId: asker },
          ...{ cause: { kind: "consult", questionId: "q", jobId: asker, depth: 1 }, trigger: { type: "consult", questionId: "q", outputs: {} } },
        });
        return id;
      },
      ownerId,
    ],
    ["a Job they started by hand on a Workspace button", async () => (await job()).runId, null],
    [
      "a Job of a Workspace trigger they opened for their account on a tool",
      async () => {
        await setButton({ access: "workspace", privateOpenedBy: ownerId });
        return (await job()).runId;
      },
      null,
    ],
    [
      "a Job of their private trigger, not opened for an account",
      async () => {
        await setButton({ access: "private", privateOpenedBy: null });
        return (await job()).runId;
      },
      ownerId,
    ],
    ["Take next's next Job on their private trigger", async () => next(ownerId), ownerId],
    ["Take next's next Job on someone else's private trigger", async () => next("mia"), null],
    [
      "Take next's next Job on a Workspace trigger",
      async () => {
        await setButton({ access: "workspace", privateOpenedBy: null });
        return next(ownerId);
      },
      null,
    ],
    ["their chat with Stem", () => chatWith(stem), null],
    ["no run", async () => undefined, null],
  ];
  const answers: [string, string | null][] = [];
  for (const [what, run] of cases) answers.push([what, await servedFor(db, await run())]);
  expect(answers).toEqual(cases.map(([what, , who]) => [what, who]));
  const mine = { access: "private", ownerId };
  expect([serves(mine, ownerId), serves(mine, "mia"), serves(mine, null), serves({ access: "workspace", ownerId: "mia" }, null)]).toEqual([
    true,
    false,
    false,
    true,
  ]);
});

test("a Job of a Workspace trigger its person opened for their account on a tool is no own work a Private one serves", async () => {
  const { context, triggerId, job } = await setup();
  await context.db.update(triggers).set({ privateOpenedBy: context.ownerId }).where(eq(triggers.id, triggerId));
  const { runId } = await job();
  expect((await ownWork(context.db, runId)).person).toBe(context.ownerId);
  expect(await servedFor(context.db, runId)).toBeNull();
});

test("a runner serves only work whose agent, trigger and restricted items its registrant may open, a Workspace one too", async () => {
  const { context, runnerId, harnessId, agentId, triggerId, job } = await setup();
  const { db } = context;
  const on = { id: harnessId, runnerId };
  // A chat with its person's private agent, as made: its agent is no item its registrant may open.
  await db.update(agents).set({ access: "private" }).where(eq(agents.id, agentId));
  const { triggerId: chat } = await call(router.agents.chat, { agentId }, { context });
  const { runId } = await call(router.jobs.start, { triggerId: chat }, { context });
  expect(await holdsRun(db, runId, runnerId)).toBe(true);
  await db.update(runners).set({ ownerId: "mia" }).where(eq(runners.id, runnerId));
  expect(await holdsRun(db, runId, runnerId)).toBe(false);
  expect(await serveProblem(db, runId, on)).toContain("engine.fail.notHeld");
  // A registrant since gone holds nothing restricted; a model key has no runner to hold.
  await db.update(runners).set({ ownerId: null }).where(eq(runners.id, runnerId));
  expect(await holdsRun(db, runId, runnerId)).toBe(false);
  expect(await serveProblem(db, runId, { id: harnessId })).toBeNull();
  // A chat opened while its agent was private keeps its private trigger, checked as any: the agent opened since, a colleague's
  // runner still can't run it, and the refusal names nobody; its person's own runner can.
  await db.update(agents).set({ access: "workspace" }).where(eq(agents.id, agentId));
  await db.update(runners).set({ ownerId: "mia" }).where(eq(runners.id, runnerId));
  expect(await holdsRun(db, runId, runnerId)).toBe(false);
  const refusal = (await serveProblem(db, runId, on))!;
  expect(refusal).toContain("engine.fail.notHeld");
  for (const name of ["mia", context.ownerId]) expect(refusal).not.toContain(name);
  await db.update(runners).set({ ownerId: context.ownerId }).where(eq(runners.id, runnerId));
  expect(await holdsRun(db, runId, runnerId)).toBe(true);
  const other = await call(router.agents.create, { name: "Other", harnessId, systemPrompt: "Hi.", access: "private" }, { context });
  // A Job of its person's private trigger, started as made, fails at its start, saying what to do.
  await db.update(runners).set({ ownerId: "mia" }).where(eq(runners.id, runnerId));
  await db.update(triggers).set({ access: "private" }).where(eq(triggers.id, triggerId));
  expect((await job()).step.error).toContain("engine.fail.notHeld");
  await db.update(triggers).set({ access: "workspace" }).where(eq(triggers.id, triggerId));
  expect((await job()).step.status).toBe("running");
  // So does one that used a restricted item it keeps as a limit.
  const closed = await call(router.agents.create, { name: "Closed", harnessId, systemPrompt: "Hi." }, { context });
  await db.update(agents).set({ access: "private" }).where(eq(agents.id, closed.id));
  const held = await job((id) => db.insert(runLimits).values({ runId: id, itemType: "agent", itemId: closed.id }));
  expect(held.step.error).toContain("engine.fail.notHeld");
  // And one that read a chat's private trigger, kept as a limit, its agent since opened to all: the trigger alone holds it back.
  const read = await job((id) => db.insert(runLimits).values({ runId: id, itemType: "trigger", itemId: chat }));
  expect(read.step.error).toContain("engine.fail.notHeld");
  expect((await job()).step.status).toBe("running");
  // The Runners page names the agents on it whose work it can't run, only to those who may open them.
  const unheld = async (as: typeof context) => (await call(router.runners.list, undefined, { context: as })).find((r) => r.id === runnerId)!.unheld;
  expect(await unheld(context)).toEqual([
    { id: closed.id, name: "Closed" },
    { id: other.id, name: "Other" },
  ]);
  expect(await unheld(await personContext(context, "bo", "member"))).toEqual([]);
});

test("a Take next list's next Job is held as it will be, and an answer a Job now keeps a limit of goes to no runner that can't hold it", async () => {
  const { context, runnerId, agentId, triggerId, job } = await setup();
  const { db } = context;
  const next: RunFacts = {
    ...{ source: "agent", cause: null, trigger: { type: "event", eventId: "", outputs: {} } },
    ...{ ownerId: context.ownerId, workspaceId: context.workspaceId, triggerId, workflowId: null },
  };
  await db.update(runners).set({ ownerId: "mia" }).where(eq(runners.id, runnerId));
  expect(await holdsRun(db, next, runnerId)).toBe(true);
  await db.update(triggers).set({ access: "private" }).where(eq(triggers.id, triggerId));
  expect(await holdsRun(db, next, runnerId)).toBe(false);
  await db.update(triggers).set({ access: "workspace" }).where(eq(triggers.id, triggerId));
  await db.update(agents).set({ access: "private" }).where(eq(agents.id, agentId));
  expect(await holdsRun(db, next, runnerId)).toBe(false);
  await db.update(agents).set({ access: "workspace" }).where(eq(agents.id, agentId));
  // A Job running there reads a private agent: its runner no longer holds it, before the answer goes.
  const { runId, step } = await job();
  expect(step.status).toBe("running");
  expect(await heldWhereItRuns(db, runId)).toBe(true);
  // Once it used a table only managers open, only a runner a manager holds gets it: Mia is a member.
  await db.update(runs).set({ managersOnly: true }).where(eq(runs.id, runId));
  expect(await heldWhereItRuns(db, runId)).toBe(false);
  await db.update(runners).set({ ownerId: context.ownerId }).where(eq(runners.id, runnerId));
  expect(await heldWhereItRuns(db, runId)).toBe(true);
  await db.update(runners).set({ ownerId: "mia" }).where(eq(runners.id, runnerId));
  await db.update(runs).set({ managersOnly: false }).where(eq(runs.id, runId));
  const closed = await call(
    router.agents.create,
    { name: "Closed", harnessId: (await db.select().from(agents))[0]!.harnessId, systemPrompt: "Hi." },
    { context },
  );
  await db.update(agents).set({ access: "private" }).where(eq(agents.id, closed.id));
  await db.insert(runLimits).values({ runId, itemType: "agent", itemId: closed.id });
  expect(await heldWhereItRuns(db, runId)).toBe(false);
  // Its step started again elsewhere after its token was checked: the runner the request came from still gets no answer.
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  const checked = (await jobOfToken(db, jobTokenOf(context.secrets, run!)!))!;
  expect(checked.runners).toEqual([runnerId]);
  await db.update(stepRuns).set({ runnerId: null }).where(eq(stepRuns.runId, runId));
  expect(await heldWhereItRuns(db, runId)).toBe(true);
  expect(await heldWhereItRuns(db, runId, checked.runners)).toBe(false);
});

test("a session's harness is read again at each use: a conversation shared since is nobody's own work", async () => {
  const { context, runnerId, harnessId, agentId } = await setup();
  const { db } = context;
  await db.update(harnesses).set({ access: "private" }).where(eq(harnesses.id, harnessId));
  const { triggerId } = await call(router.agents.chat, { agentId }, { context });
  const { runId } = await call(router.jobs.start, { triggerId }, { context });
  const on = { id: harnessId, runnerId };
  expect(await serveProblem(db, runId, on)).toBeNull();
  await db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, runId));
  expect(await serveProblem(db, runId, on)).toContain("engine.fail.notServed");
  // A Private runner the same; a harness since deleted is no harness's to refuse.
  await db.update(harnesses).set({ access: "workspace" }).where(eq(harnesses.id, harnessId));
  await db.update(runners).set({ access: "private" }).where(eq(runners.id, runnerId));
  expect(await serveProblem(db, runId, on)).toContain("engine.fail.notServed");
  expect(await serveProblem(db, runId, null)).toBeNull();
});

test("a session refused once its harness no longer serves it fails, and is told to end", async () => {
  const { context, engine, adapter, harnessId, agentId } = await setup();
  const { db } = context;
  await db.update(harnesses).set({ access: "private" }).where(eq(harnesses.id, harnessId));
  const { triggerId } = await call(router.agents.chat, { agentId }, { context });
  const { runId } = await call(router.jobs.start, { triggerId }, { context: { ...context, engine } });
  await engine.continueRun(runId);
  const [step] = await db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
  expect(step).toMatchObject({ status: "running" });
  // Shared since: its next message is no use of its owner's own work.
  await db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, runId));
  await call(router.runs.sendChat, { runId, text: "And then?" }, { context: { ...context, engine } }).catch(() => undefined);
  await engine.idle();
  const [now] = await db.select().from(stepRuns).where(eq(stepRuns.id, step!.id));
  expect(now).toMatchObject({ status: "failed" });
  expect(now!.error).toContain("engine.fail.notServed");
  expect(adapter.stops).toContain(step!.sessionId);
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
