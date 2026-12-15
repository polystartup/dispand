import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { afterEach, expect, test } from "vitest";
import { audit, harnesses, messages, runs, stepRuns, workspaceMembers } from "../db/schema.ts";
import type { RunEvent } from "../engine/views.ts";
import { newId } from "../ids.ts";
import { callPlatformTool } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis, secondWorkspace, stemOf } from "../runners/test-support.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";

afterEach(() => stopTelemetry());

type Context = Awaited<ReturnType<typeof ownerContext>>;

/** An agent of `context`'s workspace with `bundles`, its chat trigger, and a way to start its Jobs as anyone there. */
async function agentIn(context: Context, bundles: ("data" | "configure")[]) {
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "chat" } },
    { context },
  );
  const start = async (as: Context = context) => (await call(router.jobs.start, { triggerId: trigger.id }, { context: as })).runId;
  return { harness, agent, start };
}

/** A going Job of the owner's that may list and read Jobs (`configure`), as its session calls its tools. */
async function setup() {
  const context = await ownerContext();
  const clerk = await agentIn(context, ["configure"]);
  const runId = await clerk.start();
  return { context, clerk, job: { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: clerk.agent.id } };
}

/** The owner's Assistant and one of its chats. */
async function assistantChat(context: Context, harnessId: string) {
  const { agentId, triggerId } = await stemOf(context, harnessId);
  const { runId } = await call(router.jobs.start, { triggerId }, { context });
  return { agentId, runId };
}

/** How `runs.get` and `runs.stream`, what a reference is read through, answer `reader` for `runId`. */
async function resolve(reader: Context, runId: string) {
  const answer = (read: Promise<unknown>) =>
    read.then(
      () => "read",
      (err: { code: string; message: string }) => ({ code: err.code, message: err.message }),
    );
  return {
    get: await answer(call(router.runs.get, { runId }, { context: reader })),
    stream: await answer(call(router.runs.stream, { runId }, { context: reader }).then((events) => events.next())),
  };
}

const NOT_FOUND = { ok: false, error: "Not found: id names no Job you may read" };

test("jobs_show writes the Job's id only, published to the open chat, and its Audit row names the Job", async () => {
  const { context, clerk, job } = await setup();
  const shown = await clerk.start();
  const seen: RunEvent[] = [];
  const unsubscribe = context.engine.events.subscribe(job.runId, (e) => seen.push(e));
  const t = await captureTelemetry();
  expect(await callPlatformTool(context, job, "jobs_show", { id: shown })).toEqual({ ok: true, output: { id: shown } });
  unsubscribe();
  const reference = { kind: "job", runId: shown };
  const [message] = await context.db.select().from(messages).where(eq(messages.runId, job.runId));
  expect(message).toMatchObject({ role: "tool", text: "jobs_show", result: reference });
  // In the Job's session step, the one the chat shows.
  const [step] = await context.db.select({ sessionId: stepRuns.sessionId }).from(stepRuns).where(eq(stepRuns.id, message!.stepRunId));
  expect(step!.sessionId).not.toBeNull();
  expect(seen).toContainEqual({ type: "message", message: expect.objectContaining({ id: message!.id, result: reference }) });
  expect((await call(router.runs.get, { runId: job.runId }, { context })).messages).toContainEqual(expect.objectContaining({ result: reference }));
  const [row] = await context.db.select().from(audit).where(eq(audit.action, "platform.call"));
  expect(row).toMatchObject({ result: "ok", resourceType: "job", resourceId: shown, details: { tool: "jobs_show" } });
  const [span] = t.spans().filter((s) => s.name === "jobs.show");
  expect(span!.attributes).toMatchObject({ "dispand.job.id": job.runId, "dispand.result": "ok" });
});

test("jobs_show refuses alike every Job its Job may not read, and a Job without configure, and writes nothing", async () => {
  const { context, clerk, job } = await setup();
  // Every Job here gets its session, which a tool call needs.
  await context.db.update(harnesses).set({ maxWorking: 10 }).where(eq(harnesses.id, clerk.harness.id));
  const inside = { ...job, runId: await clerk.start() };
  // Another person's chat, in the same workspace, as a member's and a manager's.
  const bob = await personContext(context, "user_bob", "member");
  const max = await personContext(context, "user_max", "manager");
  const bobs = await clerk.start(bob);
  const maxs = await clerk.start(max);
  // The person's own Assistant chat: shown to that Assistant alone.
  const assistant = await assistantChat(context, clerk.harness.id);
  // The person's own Job in another workspace.
  // With two workspaces, the owner's requests name theirs (`a`).
  const { a, b } = await secondWorkspace(context);
  const elsewhere = await (await agentIn(b, [])).start();
  // A workflow's run is no Job.
  const workflowRun = await clerk.start(a);
  await context.db.update(runs).set({ source: "workflow" }).where(eq(runs.id, workflowRun));
  for (const id of ["run_missing", bobs, maxs, elsewhere, workflowRun]) expect(await callPlatformTool(context, job, "jobs_show", { id })).toEqual(NOT_FOUND);
  // A Job of the same person in no conversation: a button's.
  const button = await call(
    router.triggers.create,
    { agentId: clerk.agent.id, name: "Press", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: a },
  );
  const outside = { ...job, runId: (await call(router.jobs.start, { triggerId: button.id }, { context: a })).runId };
  for (const id of [job.runId, assistant.runId]) expect(await callPlatformTool(context, outside, "jobs_show", { id })).toEqual(NOT_FOUND);
  // A Job in another of the person's conversations shows their chats with its own agent, as the Assistant does with it.
  expect(await callPlatformTool(context, inside, "jobs_show", { id: assistant.runId })).toEqual(NOT_FOUND);
  expect(await callPlatformTool(context, inside, "jobs_show", { id: job.runId })).toMatchObject({ ok: true });
  const other = await call(
    router.jobs.start,
    { triggerId: (await context.db.select({ t: runs.triggerId }).from(runs).where(eq(runs.id, assistant.runId)))[0]!.t! },
    { context: a },
  );
  const asAssistant = { runId: other.runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: assistant.agentId };
  expect(await callPlatformTool(context, asAssistant, "jobs_show", { id: assistant.runId })).toMatchObject({ ok: true });

  const plain = await agentIn(a, []);
  const bare = { runId: await plain.start(), ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: plain.agent.id };
  expect(await callPlatformTool(context, bare, "jobs_show", { id: bobs })).toEqual({ ok: false, error: "This agent may not use jobs_show" });

  for (const runId of [job.runId, outside.runId])
    expect(
      await context.db
        .select()
        .from(messages)
        .where(and(eq(messages.runId, runId), eq(messages.text, "jobs_show"))),
    ).toHaveLength(0);
  const refused = await context.db
    .select()
    .from(audit)
    .where(and(eq(audit.action, "platform.call"), eq(audit.result, "refused")));
  expect(refused).toHaveLength(9);
  // A refused call names no Job: its input may be any id the agent wrote.
  for (const row of refused) expect(row.resourceId).toBeNull();
});

test("a reference resolves only for a reader who may read its Job; to anyone else, as a run that doesn't exist", async () => {
  const { context, clerk } = await setup();
  const bob = await personContext(context, "user_bob", "member");
  // Bob's chat shows another chat of his, which only he reads.
  const bobsJob = { runId: await clerk.start(bob), ownerId: "user_bob", workspaceId: context.workspaceId, agentId: clerk.agent.id };
  const shown = await clerk.start(bob);
  expect(await callPlatformTool(context, bobsJob, "jobs_show", { id: shown })).toMatchObject({ ok: true });
  // References the tool refuses to write, as an older or forged message would hold them: another
  // workspace's Job, another person's chat and Assistant chat.
  const { a, b } = await secondWorkspace(context);
  const elsewhere = await (await agentIn(b, [])).start();
  const assistant = await assistantChat(a, clerk.harness.id);
  const owners = await clerk.start(a);
  const [step] = await context.db.select({ id: messages.stepRunId }).from(messages).where(eq(messages.runId, bobsJob.runId));
  for (const runId of [elsewhere, assistant.runId, owners])
    await context.db.insert(messages).values({
      id: newId("msg"),
      ownerId: "user_bob",
      runId: bobsJob.runId,
      stepRunId: step!.id,
      role: "tool",
      text: "jobs_show",
      result: { kind: "job", runId },
    });
  // Bob reads the chat that holds them…
  const held = (await call(router.runs.get, { runId: bobsJob.runId }, { context: bob })).messages.flatMap((m) =>
    m.result && "kind" in m.result && m.result.kind === "job" ? [m.result.runId] : [],
  );
  expect(held).toEqual([shown, elsewhere, assistant.runId, owners]);
  // …and only the Job he may read resolves: the others answer as a run that was never there.
  const missing = await resolve(bob, "run_missing");
  expect(missing.get).toMatchObject({ code: "NOT_FOUND" });
  expect(missing.stream).toEqual(missing.get);
  expect(await resolve(bob, shown)).toEqual({ get: "read", stream: "read" });
  for (const runId of [elsewhere, assistant.runId, owners]) expect(await resolve(bob, runId)).toEqual(missing);
  // The owner reads their own three, and neither of Bob's chats.
  for (const runId of [elsewhere, assistant.runId, owners]) expect(await resolve(a, runId)).toEqual({ get: "read", stream: "read" });
  for (const runId of [bobsJob.runId, shown]) expect(await resolve(a, runId)).toEqual(missing);
  // Once Bob leaves the workspace, the reference he could read answers him as missing too.
  await context.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_bob"));
  expect(await resolve(bob, shown)).toEqual(missing);
});
