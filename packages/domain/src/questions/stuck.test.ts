import { call } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
import { expect, test } from "vitest";
import { agentTools, questions, runners, runs, stepRuns, tools } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { liveSession, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";

test("a tool whose sign-in stopped working is stuck for whoever signed it in and managers, until it is signed in again", async () => {
  const owner = await ownerContext();
  const dee = await personContext(owner, "dee", "member");
  const bo = await personContext(owner, "bo", "member");
  const cy = await personContext(owner, "cy", "manager");
  const signedInAt = new Date("2026-12-03T10:12:00Z");
  await owner.db.insert(tools).values({
    id: "tool_gmail",
    workspaceId: owner.workspaceId,
    name: "Gmail",
    kind: "http",
    auth: "oauth",
    oauthStatus: "connected",
    signedInAt,
    signedInBy: "dee",
  } as never);
  const agent = await call(router.agents.list, undefined, { context: owner });
  if (agent[0]) await owner.db.insert(agentTools).values({ agentId: agent[0].id, toolId: "tool_gmail" });
  const stuck = async (context: typeof owner) => (await call(router.questions.stuck, undefined, { context })).signIns;
  const counted = async (context: typeof owner) => (await call(router.questions.count, undefined, { context })).count;
  // Connected: nothing is stuck.
  expect(await stuck(dee)).toEqual([]);
  const before = { dee: await counted(dee), bo: await counted(bo), cy: await counted(cy) };
  await owner.db.update(tools).set({ oauthStatus: "reauthorize" }).where(eq(tools.id, "tool_gmail"));
  const item = { id: "tool_gmail", name: "Gmail", signedInAt, signedInBy: "dee", agents: agent[0] ? 1 : 0, triggers: 0 };
  expect(await stuck(dee)).toEqual([item]);
  expect(await stuck(cy)).toEqual([item]);
  // Another member, who didn't sign it in, has nothing to do there.
  expect(await stuck(bo)).toEqual([]);
  expect({ dee: await counted(dee), bo: await counted(bo), cy: await counted(cy) }).toEqual({ dee: before.dee + 1, bo: before.bo, cy: before.cy + 1 });
  // An agent that gets it through a skill requiring it uses it too, counted once beside one given it directly.
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const mail = await call(
    router.skills.create,
    { name: "mail", description: "Mail", instructions: "Reply.", requiredToolIds: ["tool_gmail"] },
    { context: owner },
  );
  const clerk = await call(
    router.agents.create,
    { name: "Clerk", harnessId: harness.id, systemPrompt: "", skillPackageIds: [mail.packageId] },
    { context: owner },
  );
  expect(await stuck(cy)).toMatchObject([{ agents: item.agents + 1 }]);
  await owner.db.insert(agentTools).values({ agentId: clerk.id, toolId: "tool_gmail" });
  expect(await stuck(cy)).toMatchObject([{ agents: item.agents + 1 }]);
  // Signed in again: it leaves by itself.
  await owner.db.update(tools).set({ oauthStatus: "connected" }).where(eq(tools.id, "tool_gmail"));
  expect(await stuck(cy)).toEqual([]);
});

test("a runner that holds open Jobs back for 15 minutes is stuck for managers, refused for its version or offline, until it is back", async () => {
  const base = await ownerContext();
  const link = { online: false };
  const owner = { ...base, hub: Object.assign(Object.create(base.hub) as typeof base.hub, { isOnline: () => link.online }) };
  const member = { ...(await personContext(owner, "bo", "member")), hub: owner.hub };
  const { runnerId } = await runnerWithClis(owner, "Office-mac");
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const place = { workspaceId: owner.workspaceId, ownerId: owner.ownerId };
  await liveSession(owner.db, place, runnerId, agent.id, "run_a");
  await liveSession(owner.db, place, runnerId, agent.id, "run_b");
  const held = async (context: typeof owner) => (await call(router.questions.stuck, undefined, { context })).runners;
  // Just gone: a restart or a short loss isn't stuck yet.
  expect(await held(owner)).toEqual([]);
  const since = new Date(Date.now() - 20 * 60_000);
  await owner.db.update(runners).set({ lastSeenAt: since }).where(eq(runners.id, runnerId));
  expect(await held(owner)).toEqual([{ id: runnerId, name: "Office-mac", since, jobs: 2, refused: false }]);
  expect(await held(member)).toEqual([]);
  // One queued for a slot of its harness is held back too.
  await owner.db.insert(runs).values({ id: "run_q", ...place, source: "agent", agentId: agent.id, version: 1, status: "running" });
  await owner.db
    .insert(stepRuns)
    .values({ id: "run_q_step", runId: "run_q", nodeId: "job", status: "pending", harnessId: harness.id, queuedAt: new Date(), queueClass: "new" });
  expect(await held(owner)).toMatchObject([{ jobs: 3 }]);
  await owner.db.delete(runs).where(eq(runs.id, "run_q"));
  // One whose Job waits for a person's answer waits for them, not the runner.
  await owner.db.update(stepRuns).set({ status: "waiting" }).where(eq(stepRuns.id, "run_a_step"));
  const payload = { kind: "permission" as const, toolName: "Bash", input: {}, canAlwaysAllow: false };
  await owner.db
    .insert(questions)
    .values({ id: "q_wait", runId: "run_a", stepRunId: "run_a_step", placement: "notifications", kind: "approval", payload, status: "pending" });
  expect(await held(owner)).toMatchObject([{ jobs: 1 }]);
  await owner.db.delete(questions).where(eq(questions.id, "q_wait"));
  await owner.db.update(stepRuns).set({ status: "running" }).where(eq(stepRuns.id, "run_a_step"));
  // Another person's conversation of their own: held back too, but how much private work there is isn't said.
  await liveSession(owner.db, { workspaceId: owner.workspaceId, ownerId: "bo" }, runnerId, agent.id, "run_p");
  await owner.db.update(runs).set({ conversationId: "run_p" }).where(eq(runs.id, "run_p"));
  expect(await held(owner)).toMatchObject([{ jobs: 2 }]);
  await owner.db
    .update(runs)
    .set({ status: "succeeded" })
    .where(inArray(runs.id, ["run_a", "run_b"]));
  expect(await held(owner)).toMatchObject([{ jobs: 0 }]);
  await owner.db
    .update(runs)
    .set({ status: "running" })
    .where(inArray(runs.id, ["run_a", "run_b"]));
  await owner.db.update(runners).set({ protocolVersion: 1 }).where(eq(runners.id, runnerId));
  expect(await held(owner)).toMatchObject([{ refused: true }]);
  // A Job that ended holds nothing back.
  await owner.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, "run_a"));
  expect(await held(owner)).toMatchObject([{ jobs: 1 }]);
  link.online = true;
  expect(await held(owner)).toEqual([]);
});
