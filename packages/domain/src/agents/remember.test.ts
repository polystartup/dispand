import { permissionsOf } from "./test-support.ts";
import { runnerServerName } from "../engine/tooling.ts";
import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { JOB_STEP } from "../engine/job-def.ts";
import { expect, onTestFinished, test } from "vitest";
import { agents, agentTables, audit, questions, runs, stepRuns, tools, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, ownerContext, personContext } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { toolPermissionTarget } from "./tool-ask.ts";
import { mayNotChange, offerForQuestion, remember, toolAnswerPermission, rememberedDecision, type Subject } from "./remember.ts";
import { runBound } from "../engine/views.ts";
import { toolMark } from "../tools/store.ts";

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "CLI", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const action = "sentinel_private_action";
  await context.db.insert(tools).values({
    id: "tool_mail",
    ownerId: context.ownerId,
    workspaceId: context.workspaceId,
    name: "Mail",
    kind: "runner",
    runnerId,
    runnerTool: "mail",
    actions: [{ name: action, description: "", inputSchema: {} }],
  });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: ["tool_mail"] }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
  const [step] = await context.db
    .select()
    .from(stepRuns)
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, JOB_STEP)));
  const [tool] = await context.db.select().from(tools).where(eq(tools.id, "tool_mail"));
  const subject: Subject = { kind: "tool", agentId: agent.id, toolId: tool!.id, action, target: toolPermissionTarget(tool!) };
  const by = { type: "user" as const, userId: context.ownerId };
  await context.db.insert(questions).values({
    id: "q_tool",
    ownerId: context.ownerId,
    addresseeId: context.ownerId,
    runId,
    stepRunId: step!.id,
    sessionId: step!.sessionId,
    placement: "notifications",
    kind: "approval",
    payload: { kind: "permission", toolName: "mcp__mail__draft", input: {}, canAlwaysAllow: true },
    status: "pending",
    // As the engine offers it: with the tool's mark, made with the install's secret box.
    remember: { scopes: ["run", "always"], subject, mark: toolMark(context.secrets, { tool: tool!, mine: null }) },
  });
  const state = async () => (await context.db.select().from(runs).where(eq(runs.id, runId)))[0]!.remembered;
  const saved = () => permissionsOf(context.db, agent.id, tool!.id);
  return { context, agent, trigger, runId, subject, by, state, saved, step: step!, mark: toolMark(context.secrets, { tool: tool!, mine: null }) };
}

test("run memory is isolated, survives a reload, and keeps allow and deny disjoint", async () => {
  const s = await setup();
  const input = { questionId: "q_tool", secrets: s.context.secrets, decision: "allow" as const, scope: "run" as const, by: s.by };
  expect(await remember(s.context.db, input)).toBe(true);
  expect(await remember(s.context.db, input)).toBe(true);
  expect(await s.state()).toEqual({ allow: [s.subject], deny: [] });
  expect(rememberedDecision(await s.state(), s.subject)).toBe("allow");
  expect(await s.saved()).toMatchObject({ unasked: [], denied: [] });
  const another = await call(router.jobs.start, { triggerId: s.trigger.id }, { context: s.context });
  expect((await s.context.db.select().from(runs).where(eq(runs.id, another.runId)))[0]!.remembered).toEqual({ allow: [], deny: [] });
  expect(await remember(s.context.db, { ...input, decision: "deny" })).toBe(true);
  expect(await s.state()).toEqual({ allow: [], deny: [s.subject] });
  expect(rememberedDecision(await s.state(), s.subject)).toBe("deny");
  expect(rememberedDecision(await s.state(), { ...s.subject, target: "another-target" })).toBeNull();
  expect(rememberedDecision(await s.state(), { ...s.subject, agentId: "another-agent" })).toBeNull();
});

test.each(["allow", "deny"] as const)("future-run %s changes the agent's action permission only", async (decision) => {
  const s = await setup();
  expect(await remember(s.context.db, { questionId: "q_tool", secrets: s.context.secrets, decision, scope: "always", by: s.by })).toBe(true);
  expect(await s.saved()).toMatchObject({ unasked: decision === "allow" ? [s.subject.action] : [], denied: decision === "deny" ? [s.subject.action] : [] });
  expect(await s.state()).toEqual({ allow: [], deny: [] });
  expect(
    await s.context.db.select({ agent: audit.resourceId, actor: audit.actor, details: audit.details }).from(audit).where(eq(audit.action, "agent.updated")),
  ).toEqual([{ agent: s.agent.id, actor: s.by, details: { permissions: "changed", toolId: s.subject.toolId } }]);
});

test("an answer to a question that holds no mark of its tool, asked before marks were kept, is never remembered", async () => {
  const s = await setup();
  await s.context.db
    .update(questions)
    .set({ remember: { scopes: ["run", "always"], subject: s.subject } })
    .where(eq(questions.id, "q_tool"));
  for (const scope of ["run", "always"] as const)
    expect(await remember(s.context.db, { questionId: "q_tool", secrets: s.context.secrets, decision: "allow", scope, by: s.by })).toBe(false);
  expect(await s.state()).toEqual({ allow: [], deny: [] });
  expect(await s.saved()).toMatchObject({ unasked: [], denied: [] });
});

test("only the owner may remember a scope explicitly offered by the server", async () => {
  const s = await setup();
  const input = { questionId: "q_tool", secrets: s.context.secrets, decision: "allow" as const, scope: "run" as const, by: s.by };
  expect(await remember(s.context.db, { ...input, by: { type: "agent", agentId: s.agent.id, runId: s.runId, name: "Clerk" } })).toBe(false);
  expect(await remember(s.context.db, { ...input, by: { type: "user", userId: "another-owner" } })).toBe(false);
  await s.context.db
    .update(questions)
    .set({ remember: { scopes: ["run"], subject: s.subject, mark: s.mark } })
    .where(eq(questions.id, "q_tool"));
  expect(await remember(s.context.db, { ...input, scope: "always" })).toBe(false);
  await s.context.db.update(questions).set({ remember: null }).where(eq(questions.id, "q_tool"));
  expect(await remember(s.context.db, input)).toBe(false);
  expect(await s.state()).toEqual({ allow: [], deny: [] });
  expect(await s.saved()).toMatchObject({ unasked: [], denied: [] });
});

test.each(["request_approval", "checkpoint", "ask"])("%s cannot carry a remembered tool permission", async (toolName) => {
  const s = await setup();
  await s.context.db
    .update(questions)
    .set({ payload: { kind: "permission", toolName, input: {}, canAlwaysAllow: true } })
    .where(eq(questions.id, "q_tool"));
  expect(await remember(s.context.db, { questionId: "q_tool", secrets: s.context.secrets, decision: "allow", scope: "run", by: s.by })).toBe(false);
  expect(await s.state()).toEqual({ allow: [], deny: [] });
});

test("a changed target or revoked action cannot be revived by a pending remembered allow", async () => {
  const s = await setup();
  const input = { questionId: "q_tool", secrets: s.context.secrets, decision: "allow" as const, scope: "run" as const, by: s.by };
  await s.context.db.update(tools).set({ permissionRevision: 1 }).where(eq(tools.id, s.subject.toolId));
  expect(await remember(s.context.db, input)).toBe(false);
  await s.context.db.update(tools).set({ permissionRevision: 0 }).where(eq(tools.id, s.subject.toolId));
  await call(
    router.agents.setToolPermission,
    { agentId: s.agent.id, toolId: s.subject.toolId, action: s.subject.action, permission: "off" },
    { context: s.context },
  );
  expect(await remember(s.context.db, input)).toBe(false);
  expect(await remember(s.context.db, { ...input, scope: "always" })).toBe(false);
  expect(await s.saved()).toMatchObject({ unasked: [], denied: [s.subject.action] });
});

test("finished runs and answered questions cannot acquire remembered permissions", async () => {
  const s = await setup();
  const input = { questionId: "q_tool", secrets: s.context.secrets, decision: "allow" as const, scope: "run" as const, by: s.by };
  await s.context.db.update(questions).set({ status: "answered" }).where(eq(questions.id, "q_tool"));
  expect(await remember(s.context.db, input)).toBe(false);
  await s.context.db.update(questions).set({ status: "pending" }).where(eq(questions.id, "q_tool"));
  await s.context.db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, s.runId));
  expect(await remember(s.context.db, input)).toBe(false);
});

/** The agent names a table only managers open, and its run and that run's question are those of `member`, whose role `setRole` changes. */
async function onManagersTable({ context, agent, runId }: Awaited<ReturnType<typeof setup>>) {
  const { db } = context;
  const member = await personContext(context, "mem", "member");
  const table = await call(router.tables.create, { name: "Salaries" }, { context });
  await db.update(agents).set({ allTables: false }).where(eq(agents.id, agent.id));
  await db.insert(agentTables).values({ agentId: agent.id, tableId: table.id });
  await call(router.tables.setManagersOnly, { id: table.id, managersOnly: true }, { context });
  await db.update(runs).set({ ownerId: "mem" }).where(eq(runs.id, runId));
  await db.update(questions).set({ ownerId: "mem", addresseeId: "mem" }).where(eq(questions.runId, runId));
  const setRole = (role: "manager" | "member") => db.update(workspaceMembers).set({ role }).where(eq(workspaceMembers.userId, "mem"));
  return { member, setRole };
}

test.each(["allow", "deny"] as const)(
  "always (%s), answered by a member on an agent that names a table only managers open, holds for this run alone; by a manager, for good",
  async (decision) => {
    const s = await setup();
    const { member, setRole } = await onManagersTable(s);
    const always = { questionId: "q_tool", answer: { kind: "permission" as const, decision, remember: "always" as const } };
    const by = { type: "user" as const, userId: "mem" };
    expect(await remember(s.context.db, { questionId: "q_tool", secrets: s.context.secrets, decision, scope: "always", by })).toBe(false);
    await call(router.questions.answer, always, { context: member });
    expect(await s.saved()).toEqual({ unasked: [], denied: [] });
    expect(await s.state()).toEqual({ allow: [], deny: [], [decision]: [s.subject] });
    const [q] = await s.context.db.select().from(questions).where(eq(questions.id, "q_tool"));
    expect(q).toMatchObject({ status: "answered", answer: { decision, remember: "run" } });

    await setRole("manager");
    await s.context.db
      .update(runs)
      .set({ remembered: { allow: [], deny: [] } })
      .where(eq(runs.id, s.runId));
    await s.context.db.update(questions).set({ status: "pending", answer: null, consumedAt: null }).where(eq(questions.id, "q_tool"));
    await call(router.questions.answer, always, { context: member });
    const action = s.subject.kind === "tool" ? s.subject.action : "";
    expect(await s.saved()).toEqual(decision === "allow" ? { unasked: [action], denied: [] } : { unasked: [], denied: [action] });
  },
);

test("memory telemetry records only bounded decisions and outcomes", async () => {
  const s = await setup();
  const telemetry = await captureTelemetry();
  onTestFinished(() => telemetry.stop());
  await remember(s.context.db, { questionId: "q_tool", secrets: s.context.secrets, decision: "allow", scope: "run", by: s.by });
  expect(telemetry.spans().some((span) => span.name === "permission.remember")).toBe(true);
  expect(await telemetry.metrics()).toContainEqual({
    name: "dispand.permissions.remembered",
    attributes: { "dispand.permission.scope": "run", "dispand.answer.decision": "allow", "dispand.result": "ok" },
  });
  expect(await telemetry.all()).not.toContain(s.subject.action);
});

test("workflow sessions may remember for their run but cannot change an agent's future permission", async () => {
  const s = await setup();
  await s.context.db
    .update(runs)
    .set({
      source: "workflow",
      agentId: null,
      snapshot: null,
      def: {
        trigger: { type: "manual", field: { id: "go", key: "go", type: "button", label: "Go" } },
        steps: [{ id: s.step.nodeId, key: "work", type: "agent", name: "Work", agentId: s.agent.id, prompt: "Work" }],
        edges: [],
      },
    })
    .where(eq(runs.id, s.runId));
  const input = { questionId: "q_tool", secrets: s.context.secrets, decision: "allow" as const, by: s.by };
  expect(await remember(s.context.db, { ...input, scope: "always" })).toBe(false);
  expect(await remember(s.context.db, { ...input, scope: "run" })).toBe(true);
  expect(await s.saved()).toMatchObject({ unasked: [], denied: [] });
});

test.each(["run", "always"] as const)("%s memory rolls back with the enclosing answer transaction", async (scope) => {
  const s = await setup();
  await expect(
    s.context.db.transaction(async (tx) => {
      expect(await remember(tx, { questionId: "q_tool", secrets: s.context.secrets, decision: "allow", scope, by: s.by })).toBe(true);
      await tx.update(questions).set({ status: "answered" }).where(eq(questions.id, "q_tool"));
      throw new Error("answer rollback");
    }),
  ).rejects.toThrow("answer rollback");
  expect(await s.state()).toEqual({ allow: [], deny: [] });
  expect(await s.saved()).toMatchObject({ unasked: [], denied: [] });
  expect((await s.context.db.select().from(questions).where(eq(questions.id, "q_tool")))[0]!.status).toBe("pending");
});

test("an offer for another agent cannot write run memory", async () => {
  const s = await setup();
  await s.context.db
    .update(questions)
    .set({ remember: { scopes: ["run"], subject: { ...s.subject, agentId: "another-agent" }, mark: s.mark } })
    .where(eq(questions.id, "q_tool"));
  expect(await remember(s.context.db, { questionId: "q_tool", secrets: s.context.secrets, decision: "allow", scope: "run", by: s.by })).toBe(false);
  expect(await s.state()).toEqual({ allow: [], deny: [] });
});

test("offers resolve runner identity and workflow sessions never offer future-run permission", async () => {
  const s = await setup();
  const [tool] = await s.context.db.select().from(tools).where(eq(tools.id, s.subject.toolId));
  const name = `mcp__${runnerServerName({ id: tool!.id, runnerId: tool!.runnerId!, tool: tool!.runnerTool! })}__${s.subject.action}`;
  const input = {
    ownerId: s.context.ownerId,
    sessionId: s.step.sessionId!,
    questionId: "rq_native",
    payload: { kind: "permission" as const, toolName: name, input: {}, canAlwaysAllow: false },
    harness: "codex",
  };
  expect(await offerForQuestion(s.context.db, input)).toMatchObject({ remember: { scopes: ["run", "always"], subject: s.subject } });
  // A session on another runner was never given this copy: its question offers nothing for it.
  const { runnerId: laptop } = await runnerWithClis(s.context, "Laptop");
  await s.context.db.update(stepRuns).set({ runnerId: laptop }).where(eq(stepRuns.id, s.step.id));
  expect(await offerForQuestion(s.context.db, input)).toBeNull();
  await s.context.db.update(stepRuns).set({ runnerId: tool!.runnerId }).where(eq(stepRuns.id, s.step.id));
  await s.context.db
    .update(runs)
    .set({
      source: "workflow",
      agentId: null,
      snapshot: null,
      def: {
        trigger: { type: "manual", field: { id: "go", key: "go", type: "button", label: "Go" } },
        steps: [{ id: s.step.nodeId, key: "work", type: "agent", name: "Work", agentId: s.agent.id, prompt: "Work" }],
        edges: [],
      },
    })
    .where(eq(runs.id, s.runId));
  expect(await offerForQuestion(s.context.db, input)).toMatchObject({ remember: { scopes: ["run"], subject: s.subject } });
  expect(
    await offerForQuestion(s.context.db, { ...input, payload: { ...input.payload, toolName: "mcp__other__draft", input: { remember: "always" } } }),
  ).toBeNull();
});

test("an ambiguous Claude action alias cannot offer permission for the wrong action", async () => {
  const s = await setup();
  const [tool] = await s.context.db.select().from(tools).where(eq(tools.id, s.subject.toolId));
  await s.context.db
    .update(tools)
    .set({ actions: ["send.email", "send_email"].map((name) => ({ name, description: "", inputSchema: {} })) })
    .where(eq(tools.id, tool!.id));
  const name = `mcp__${runnerServerName({ id: tool!.id, runnerId: tool!.runnerId!, tool: tool!.runnerTool! })}__send_email`;
  const input = {
    ownerId: s.context.ownerId,
    sessionId: s.step.sessionId!,
    questionId: "rq_native",
    payload: { kind: "permission" as const, toolName: name, input: {}, canAlwaysAllow: true },
    harness: "claude-code",
  };
  expect(await offerForQuestion(s.context.db, input)).toBeNull();
  expect(await offerForQuestion(s.context.db, { ...input, harness: "codex" })).toMatchObject({ remember: { subject: { action: "send_email" } } });
});

test("an undelivered remembered allow is checked again before native caching", async () => {
  const s = await setup();
  await remember(s.context.db, { questionId: "q_tool", secrets: s.context.secrets, decision: "allow", scope: "run", by: s.by });
  await s.context.db
    .update(questions)
    .set({ status: "answered", answer: { kind: "permission", decision: "allow", remember: "run" } })
    .where(eq(questions.id, "q_tool"));
  const [q] = await s.context.db.select().from(questions).where(eq(questions.id, "q_tool"));
  expect(await toolAnswerPermission(s.context.db, runBound(q!))).toBe("remember");
  await call(
    router.agents.setToolPermission,
    { agentId: s.agent.id, toolId: s.subject.toolId, action: s.subject.action, permission: "off" },
    { context: s.context },
  );
  expect(await toolAnswerPermission(s.context.db, runBound(q!))).toBe("deny");
  await call(
    router.agents.setToolPermission,
    { agentId: s.agent.id, toolId: s.subject.toolId, action: s.subject.action, permission: "ask" },
    { context: s.context },
  );
  await s.context.db
    .update(runs)
    .set({ remembered: { allow: [], deny: [] } })
    .where(eq(runs.id, s.runId));
  expect(await toolAnswerPermission(s.context.db, runBound(q!))).toBe("once");
  await s.context.db.update(tools).set({ permissionRevision: 1 }).where(eq(tools.id, s.subject.toolId));
  expect(await toolAnswerPermission(s.context.db, runBound(q!))).toBe("deny");
});

test("on Stem, Always is offered only to who holds Change workspace settings: it changes Stem for everyone's chats", async () => {
  const s = await setup();
  const [tool] = await s.context.db.select().from(tools).where(eq(tools.id, s.subject.toolId));
  const name = `mcp__${runnerServerName({ id: tool!.id, runnerId: tool!.runnerId!, tool: tool!.runnerTool! })}__${s.subject.action}`;
  const input = {
    ownerId: s.context.ownerId,
    sessionId: s.step.sessionId!,
    questionId: "rq_stem",
    payload: { kind: "permission" as const, toolName: name, input: {}, canAlwaysAllow: false },
    harness: "codex",
  };
  await s.context.db.update(agents).set({ builtIn: "assistant" }).where(eq(agents.id, s.subject.agentId));
  expect(await offerForQuestion(s.context.db, input)).toMatchObject({ remember: { scopes: ["run", "always"] } });
  // A member's chat with Stem: this run only.
  await personContext(s.context, "mia", "member");
  await s.context.db.update(runs).set({ ownerId: "mia" }).where(eq(runs.id, s.step.runId));
  expect(await offerForQuestion(s.context.db, input)).toMatchObject({ remember: { scopes: ["run"] } });
  // And an answer offered before is kept for good only while its person holds it, read as it is answered.
  const refused = (userId: string) => s.context.db.transaction((tx) => mayNotChange(tx, s.context.workspaceId, userId, s.subject.agentId));
  expect(await refused("mia")).toBe(true);
  expect(await refused(s.context.ownerId)).toBe(false);
  // Another agent's run of hers still offers it.
  await s.context.db.update(agents).set({ builtIn: null }).where(eq(agents.id, s.subject.agentId));
  expect(await offerForQuestion(s.context.db, input)).toMatchObject({ remember: { scopes: ["run", "always"] } });
});
