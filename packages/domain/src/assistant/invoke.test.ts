import { call } from "@orpc/server";
import type { ServerToRunner } from "@dispand/runner-protocol";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { agents, messages, runners as runnersTable, runs, skills, stepRuns, tools, skillPackages, user } from "../db/schema.ts";
import { fakeModel, say, use } from "../cloud/test-model.ts";
import { createEngine } from "../engine/cli-harness.ts";
import { CliHarnessAdapter } from "../engine/cli-harness.ts";
import { Engine } from "../engine/engine.ts";
import { sessionTooling } from "../engine/tooling.ts";
import { router } from "../rpc/router.ts";
import { launchedStep, runnerWithClis, ownerContext, personContext, recordingHub, stemOf } from "../runners/test-support.ts";
import { readSkill } from "../skills/cloud.ts";
import { invokedSnapshot } from "./invoke.ts";
import { packageForRunner } from "../skills/runner-access.ts";

async function setup() {
  const base = await ownerContext();
  const { runnerId } = await runnerWithClis(base, "Runner");
  const harness = await call(router.harnesses.create, { name: "CLI", kind: "claude-code", runnerId, permissionMode: "default" }, { context: base });
  const assistant = await stemOf(base, harness.id);
  const pkg = await call(
    router.skills.create,
    {
      name: "tidy",
      description: "Tidy",
      instructions: "Read references/rules.md",
      files: [{ path: "references/rules.md", base64: Buffer.from("Trim cells").toString("base64") }],
      requiredToolIds: [],
    },
    { context: base },
  );
  const [skill] = await base.db.select().from(skills).where(eq(skills.packageId, pkg.packageId));
  const sent: ServerToRunner[] = [];
  const hub = recordingHub(sent);
  const engine = new Engine(base.db, new CliHarnessAdapter(base.db, hub, base.secrets), undefined, undefined, undefined, base.secrets);
  onTestFinished(() => engine.stop());
  return { context: { ...base, engine }, runnerId, assistant, pkg, skill: skill!, sent, engine };
}

test("an explicit choice loads the package and its references only in this conversation", async () => {
  const s = await setup();
  const { runId } = await call(router.jobs.start, { triggerId: s.assistant.triggerId, skillId: s.skill.id }, { context: s.context });
  await vi.waitFor(() => expect(s.sent.some((m) => m.type === "session.start")).toBe(true));
  const start = s.sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []))[0]!;
  expect(start.skills).toContainEqual({ name: "tidy", packageId: s.pkg.packageId });
  expect(await packageForRunner(s.context.db, s.runnerId, s.pkg.packageId, start.sessionId)).toMatchObject({
    files: expect.arrayContaining([expect.objectContaining({ path: "tidy/references/rules.md" })]),
  });
  expect((await readSkill(s.context.db, start.sessionId, { skill: "tidy", path: "references/rules.md" })).text).toBe("Trim cells");
  const permanent = await call(router.agents.get, { id: s.assistant.agentId }, { context: s.context });
  expect(permanent.skills.some((p) => p.packageId === s.pkg.packageId)).toBe(false);
  const [run] = await s.context.db.select().from(runs).where(eq(runs.id, runId));
  expect(run?.snapshot?.invokedSkills).toEqual([s.pkg.packageId]);
  await call(router.skills.delete, { packageId: s.pkg.packageId }, { context: s.context });
  expect((await sessionTooling(s.context.db, start.sessionId)).skills.some((p) => p.packageId === s.pkg.packageId)).toBe(false);
});

test("a skill is invoked in the chat of any agent with configure, and of none without it", async () => {
  const s = await setup();
  const { harnessId } = await call(router.agents.get, { id: s.assistant.agentId }, { context: s.context });
  const chatOf = async (name: string, bundles: ("data" | "configure")[]) => {
    const agent = await call(router.agents.create, { name, harnessId, systemPrompt: "", bundles }, { context: s.context });
    return call(
      router.triggers.create,
      { agentId: agent.id, name: "Ask", instructions: "", config: { kind: "manual", placement: "chat" } },
      { context: s.context },
    );
  };
  const clerk = await chatOf("Clerk", ["data"]);
  await expect(call(router.jobs.start, { triggerId: clerk.id, skillId: s.skill.id }, { context: s.context })).rejects.toMatchObject({
    data: { key: "engine.skillChatOnly" },
  });
  const builder = await chatOf("Builder", ["configure"]);
  await call(router.jobs.start, { triggerId: builder.id, skillId: s.skill.id }, { context: s.context });
  await vi.waitFor(() => expect(s.sent.some((m) => m.type === "session.start")).toBe(true));
  const start = s.sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []))[0]!;
  expect(start.skills).toContainEqual({ name: "tidy", packageId: s.pkg.packageId });
  // Its runner may fetch the package, which no agent has.
  expect(await packageForRunner(s.context.db, s.runnerId, s.pkg.packageId, start.sessionId)).toMatchObject({ name: "tidy" });
});

test("a private skill invocation follows its conversation and authorizes no other conversation's session", async () => {
  const { context, engine, assistant, runnerId, skill, pkg, sent } = await setup();
  const member = await personContext(context, "user_other", "member");
  const privateRun = await engine.startJob(assistant.triggerId, member.ownerId, undefined, skill.id);
  const starts = () => sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []));
  const old = await vi.waitFor(() => {
    expect(starts()).toHaveLength(1);
    return starts()[0]!.sessionId;
  });
  await engine.onHarnessEvent(old, { type: "turn-end" }, { runnerId, seq: 1 });
  const nextRunner = await runnerWithClis(context, "Next");
  const next = await call(
    router.harnesses.create,
    { name: "Next", kind: "claude-code", runnerId: nextRunner.runnerId, permissionMode: "default" },
    { context },
  );
  const agent = await call(router.agents.create, { name: "Research", harnessId: next.id, systemPrompt: "" }, { context });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Ask", config: { kind: "manual", placement: "chat" }, instructions: "" },
    { context },
  );
  const saved = await call(router.agents.get, { id: assistant.agentId }, { context });
  // Another conversation on the same runner: its session doesn't get the package the private one holds.
  await engine.startJob(trigger.id, context.ownerId, undefined, undefined, { harnessId: saved.harnessId, model: null, effort: null });
  const other = await vi.waitFor(() => {
    expect(starts()).toHaveLength(2);
    return starts()[1]!;
  });
  expect(other.skills).not.toContainEqual(expect.objectContaining({ packageId: pkg.packageId }));
  expect(await packageForRunner(context.db, runnerId, pkg.packageId, other.sessionId)).toBeNull();
  expect(await packageForRunner(context.db, runnerId, pkg.packageId, old)).toMatchObject({ name: "tidy" });
  // The moving chat's own invocation goes with it to a runner no agent of it is on.
  await engine.setChatSelection(privateRun, { harnessId: next.id, model: null, effort: null }, member.ownerId);
  expect(await packageForRunner(context.db, nextRunner.runnerId, pkg.packageId, old)).toBeNull();
  await engine.sendChat(privateRun, "Continue here");
  await engine.onHarnessEvent(old, { type: "session-ended" }, { runnerId, seq: 2 });
  const replacement = await vi.waitFor(() => {
    const found = starts().find((s) => s.sessionId !== old && s.sessionId !== other.sessionId);
    expect(found).toMatchObject({ skills: expect.arrayContaining([{ name: "tidy", packageId: pkg.packageId }]) });
    return found!;
  });
  expect(await packageForRunner(context.db, nextRunner.runnerId, pkg.packageId, replacement.sessionId)).toMatchObject({ name: "tidy" });
});

test("an idle conversation reloads with the selected package and keeps its original harness", async () => {
  const s = await setup();
  const runId = await s.engine.startJob(s.assistant.triggerId, s.context.ownerId);
  await vi.waitFor(() => expect(s.sent.some((m) => m.type === "session.start")).toBe(true));
  const start = s.sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []))[0]!;
  await s.engine.onHarnessEvent(start.sessionId, { type: "cli-session", cliSessionId: "cli_1" }, { runnerId: s.runnerId, seq: 1 });
  await s.engine.onHarnessEvent(start.sessionId, { type: "turn-end" }, { runnerId: s.runnerId, seq: 2 });
  const nextHarness = await call(
    router.harnesses.create,
    { name: "Other", kind: "codex", runnerId: s.runnerId, permissionMode: "default" },
    { context: s.context },
  );
  await s.context.db.update(agents).set({ harnessId: nextHarness.id }).where(eq(agents.id, s.assistant.agentId));
  await call(router.runs.sendChat, { runId, text: "/tidy:tidy these rows", skillId: s.skill.id }, { context: s.context });
  const [step] = await s.context.db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
  expect(step?.harness?.kind).toBe("claude-code");
  expect(step?.resumeAfterSession?.sessionId).toBe(start.sessionId);
  await s.engine.onHarnessEvent(start.sessionId, { type: "session-ended" }, { runnerId: s.runnerId, seq: 3 });
  await vi.waitFor(() => expect(s.sent.filter((m) => m.type === "session.start")).toHaveLength(2));
  const resumed = s.sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []))[1]!;
  expect(resumed.prompt).toBe("/tidy:tidy these rows");
  expect(resumed.skills).toContainEqual({ packageId: s.pkg.packageId, name: "tidy" });
});

test("unknown choices and agent-originated choices are refused without creating a Job", async () => {
  const s = await setup();
  await expect(call(router.jobs.start, { triggerId: s.assistant.triggerId, skillId: "missing" }, { context: s.context })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect(await s.context.db.select().from(runs)).toEqual([]);
  const { runId } = await call(router.jobs.start, { triggerId: s.assistant.triggerId }, { context: s.context });
  const job = { ownerId: s.context.ownerId, workspaceId: s.context.workspaceId, runId, agentId: s.assistant.agentId };
  await expect(call(router.jobs.start, { triggerId: s.assistant.triggerId, skillId: s.skill.id }, { context: { ...s.context, job } })).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "workflows.ownerSkill" },
  });
  expect(await s.context.db.select({ id: runs.id }).from(runs)).toEqual([{ id: runId }]);
});

test("selected required tools still ask, and incompatible runner tools are refused", async () => {
  const s = await setup();
  await s.context.db.insert(tools).values({
    id: "tool_required",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Required",
    kind: "http",
    url: "https://tools.test/mcp",
    transport: "streamable-http",
    actions: [{ name: "write", description: "Write", inputSchema: {} }],
  });
  const pkg = await call(
    router.skills.create,
    { name: "needs-tool", description: "Needs tool", instructions: "Use write", requiredToolIds: ["tool_required", "tool_required"] },
    { context: s.context },
  );
  const [skill] = await s.context.db.select().from(skills).where(eq(skills.packageId, pkg.packageId));
  const { runId } = await call(router.jobs.start, { triggerId: s.assistant.triggerId, skillId: skill!.id }, { context: s.context });
  const step = await launchedStep(s.context.db, runId);
  const tooling = await sessionTooling(s.context.db, step.sessionId);
  expect(tooling.httpTools).toEqual([expect.objectContaining({ id: "tool_required", unasked: [] })]);
  const other = await call(router.runners.create, { name: "Other" }, { context: s.context });
  await s.context.db.insert(tools).values({
    id: "tool_elsewhere",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Elsewhere",
    kind: "runner",
    runnerId: other.runnerId,
    runnerTool: "tool",
  });
  const incompatible = await call(
    router.skills.create,
    { name: "elsewhere", description: "Other", instructions: "Other", requiredToolIds: ["tool_elsewhere"] },
    { context: s.context },
  );
  const [bad] = await s.context.db.select().from(skills).where(eq(skills.packageId, incompatible.packageId));
  await expect(call(router.jobs.start, { triggerId: s.assistant.triggerId, skillId: bad!.id }, { context: s.context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
});

test("another member's skill of the workspace can be invoked and is in the Assistant's command list", async () => {
  const s = await setup();
  await s.context.db.insert(user).values({ id: "other", name: "Other", email: "other@example.test" });
  await s.context.db
    .insert(skillPackages)
    .values({ id: "foreign_pkg", ownerId: "other", workspaceId: s.context.workspaceId, name: "foreign", description: "Foreign" });
  await s.context.db.insert(skills).values({ id: "foreign_skill", packageId: "foreign_pkg", name: "foreign", description: "Foreign" });
  // The workspace's skill: no longer refused for its author (another workspace's is, see below).
  await expect(call(router.jobs.start, { triggerId: s.assistant.triggerId, skillId: "foreign_skill" }, { context: s.context })).resolves.toMatchObject({
    runId: expect.any(String),
  });
  vi.spyOn(s.context.hub, "commands").mockRejectedValue(new Error("offline"));
  const catalog = await call(router.assistantCommands, { agentId: s.assistant.agentId }, { context: s.context });
  // Skill packages are the workspace's, whoever made them.
  expect(catalog.entries.some((e) => e.name.includes("foreign"))).toBe(true);
});

test("a cloud conversation invokes an installed skill and reads its supporting file", async () => {
  const s = await setup();
  const cloud = await call(
    router.harnesses.create,
    { type: "cloud", name: "Cloud", kind: "anthropic", apiKey: "sk-test", model: "m", systemPrompt: "" },
    { context: s.context },
  );
  await s.context.db.update(agents).set({ harnessId: cloud.id }).where(eq(agents.id, s.assistant.agentId));
  const model = fakeModel(use("read_skill", { skill: "tidy", path: "references/rules.md" }), say("Tidied"));
  const engine = createEngine(s.context.db, s.context.hub, s.context.secrets, s.context.dataEvents, { client: model.client });
  onTestFinished(() => engine.stop());
  const context = { ...s.context, engine };
  const { runId } = await call(router.jobs.start, { triggerId: s.assistant.triggerId, skillId: s.skill.id }, { context });
  await call(router.runs.sendChat, { runId, text: "/tidy:tidy these rows", skillId: s.skill.id }, { context });
  await vi.waitFor(() => expect(model.inputs).toHaveLength(2));
  expect(model.inputs[0]!.system).toContain("- tidy:");
  expect(model.inputs[1]!.items.findLast((i) => i.role === "tool")).toMatchObject({ result: "Trim cells", isError: false });
});

test("a finished conversation discovers native entries without querying its closed session", async () => {
  const s = await setup();
  const runId = await s.engine.startJob(s.assistant.triggerId, s.context.ownerId);
  await vi.waitFor(() => expect(s.sent.some((m) => m.type === "session.start")).toBe(true));
  const start = s.sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []))[0]!;
  await s.engine.onHarnessEvent(start.sessionId, { type: "cli-session", cliSessionId: "cli_done" }, { runnerId: s.runnerId, seq: 1 });
  await s.engine.onHarnessEvent(start.sessionId, { type: "result", text: "Done" }, { runnerId: s.runnerId, seq: 2 });
  const discover = vi
    .spyOn(s.context.hub, "commands")
    .mockResolvedValue({ type: "commands.replied", requestId: "r", commands: [{ name: "native:skill", description: "Native skill" }] });
  const catalog = await call(router.assistantCommands, { agentId: s.assistant.agentId, runId }, { context: s.context });
  expect(catalog.entries).toContainEqual({ name: "native:skill", description: "Native skill", source: "harness" });
  expect(discover.mock.calls[0]![1]).not.toHaveProperty("sessionId");
});

test.each(["disable", "update", "delete"] as const)("%s revokes live runner tools supplied only by an invoked skill", async (change) => {
  const s = await setup();
  await s.context.db.insert(tools).values({
    id: "runner_tool",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "Local",
    kind: "runner",
    runnerId: s.runnerId,
    runnerTool: "local",
    actions: [{ name: "write", description: "Write", inputSchema: {} }],
  });
  const fields = { name: "local-skill", description: "Local", instructions: "Use local", requiredToolIds: ["runner_tool"] };
  const pkg = await call(router.skills.create, fields, { context: s.context });
  const [skill] = await s.context.db.select().from(skills).where(eq(skills.packageId, pkg.packageId));
  await call(router.jobs.start, { triggerId: s.assistant.triggerId, skillId: skill!.id }, { context: s.context });
  await vi.waitFor(() => expect(s.sent.some((m) => m.type === "session.start")).toBe(true));
  if (change === "disable") await call(router.tools.setActionEnabled, { toolId: "runner_tool", action: "write", enabled: false }, { context: s.context });
  else if (change === "update") await call(router.skills.update, { ...fields, packageId: pkg.packageId, requiredToolIds: [] }, { context: s.context });
  else await call(router.skills.delete, { packageId: pkg.packageId }, { context: s.context });
  const narrowed = s.sent.flatMap((m) => (m.type === "session.permissions" ? [m] : []));
  expect(narrowed).toHaveLength(1);
  if (change === "disable") expect(narrowed[0]!.servers[0]?.denied).toContain("write");
  else expect(narrowed[0]!.servers).toEqual([]);
});

test("a chat's skill choice reads the run's workspace: another member's skill is there, another workspace's isn't", async () => {
  const s = await setup();
  const { runId } = await call(router.jobs.start, { triggerId: s.assistant.triggerId }, { context: s.context });
  const [run] = await s.context.db.select().from(runs).where(eq(runs.id, runId));
  await s.context.db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  await s.context.db.update(skillPackages).set({ ownerId: "user_bo" }).where(eq(skillPackages.id, s.pkg.packageId));
  await s.context.db.update(agents).set({ ownerId: "user_bo" }).where(eq(agents.id, s.assistant.agentId));
  expect((await invokedSnapshot(s.context.db, run!.workspaceId, run!.snapshot!, s.skill.id)).packageId).toBe(s.pkg.packageId);
  await expect(invokedSnapshot(s.context.db, "ws_other", run!.snapshot!, s.skill.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
});

/** An idle Assistant chat on `kind`, its thread reported, on a runner that is sandboxed or not; and a skill that brings a tool. */
async function idleChat(kind: "codex" | "claude-code", sandboxed: boolean) {
  const s = await setup();
  const harness = await call(router.harnesses.create, { name: kind, kind, runnerId: s.runnerId, permissionMode: "default" }, { context: s.context });
  await s.context.db.update(agents).set({ harnessId: harness.id }).where(eq(agents.id, s.assistant.agentId));
  const [runner] = await s.context.db.select({ clis: runnersTable.clis }).from(runnersTable).where(eq(runnersTable.id, s.runnerId));
  await s.context.db
    .update(runnersTable)
    // A container runner runs every chat but a subscriber's own on its model key.
    .set({ clis: { ...runner!.clis, ...(sandboxed ? { sandboxed, modelKeys: [kind === "codex" ? ("openai" as const) : ("anthropic" as const)] } : {}) } })
    .where(eq(runnersTable.id, s.runnerId));
  const runId = await s.engine.startJob(s.assistant.triggerId, s.context.ownerId);
  await vi.waitFor(() => expect(s.sent.some((m) => m.type === "session.start")).toBe(true));
  const start = s.sent.flatMap((m) => (m.type === "session.start" ? [m.start] : []))[0]!;
  // The runner takes the start and says so before anything else (protocol 43).
  await s.engine.onHarnessEvent(start.sessionId, { type: "received", n: 1 }, { runnerId: s.runnerId, seq: 1 });
  await s.engine.onHarnessEvent(start.sessionId, { type: "cli-session", cliSessionId: "cli_1" }, { runnerId: s.runnerId, seq: 2 });
  await s.engine.onHarnessEvent(start.sessionId, { type: "turn-end" }, { runnerId: s.runnerId, seq: 3 });
  await s.context.db.insert(tools).values({
    id: "tool_new",
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    name: "New",
    kind: "http",
    url: "https://tools.test/mcp",
    transport: "streamable-http",
    actions: [{ name: "write", description: "Write", inputSchema: {} }],
  });
  const pkg = await call(
    router.skills.create,
    { name: "writer", description: "Writes", instructions: "Use write", requiredToolIds: ["tool_new"] },
    { context: s.context },
  );
  const [withTool] = await s.context.db.select().from(skills).where(eq(skills.packageId, pkg.packageId));
  return { ...s, runId, start, withTool: withTool! };
}

test("a skill that brings tools is refused in a sandboxed Codex chat with a thread, before anything changes (#244)", async () => {
  const s = await idleChat("codex", true);
  const [before] = await s.context.db.select().from(runs).where(eq(runs.id, s.runId));
  await expect(call(router.runs.sendChat, { runId: s.runId, text: "/writer:writer go", skillId: s.withTool.id }, { context: s.context })).rejects.toMatchObject(
    { data: { key: "engine.skillCodexTools" } },
  );
  const [run] = await s.context.db.select().from(runs).where(eq(runs.id, s.runId));
  expect(run?.snapshot).toEqual(before?.snapshot);
  const [step] = await s.context.db.select().from(stepRuns).where(eq(stepRuns.sessionId, s.start.sessionId));
  expect(step?.resumeAfterSession).toBeNull();
  expect(
    await s.context.db
      .select()
      .from(messages)
      .where(and(eq(messages.runId, s.runId), eq(messages.text, "/writer:writer go"))),
  ).toEqual([]);
  // A skill that brings no tool still reloads the chat, as before.
  await call(router.runs.sendChat, { runId: s.runId, text: "/tidy:tidy these rows", skillId: s.skill.id }, { context: s.context });
  const [reloaded] = await s.context.db.select().from(stepRuns).where(eq(stepRuns.id, step!.id));
  expect(reloaded?.resumeAfterSession?.sessionId).toBe(s.start.sessionId);
});

test("a sandboxed Codex chat that ended is refused too: continuing it resumes the same thread", async () => {
  const s = await idleChat("codex", true);
  await s.engine.onHarnessEvent(s.start.sessionId, { type: "result", text: "Done" }, { runnerId: s.runnerId, seq: 4 });
  await vi.waitFor(async () => expect((await s.context.db.select().from(runs).where(eq(runs.id, s.runId)))[0]?.status).toBe("succeeded"));
  await expect(call(router.runs.sendChat, { runId: s.runId, text: "/writer:writer go", skillId: s.withTool.id }, { context: s.context })).rejects.toMatchObject(
    { data: { key: "engine.skillCodexTools" } },
  );
  expect((await s.context.db.select().from(runs).where(eq(runs.id, s.runId)))[0]?.status).toBe("succeeded");
});

test.each([
  ["codex", false],
  ["claude-code", true],
] as const)("a skill that brings tools reloads a %s chat (sandboxed: %s) as before", async (kind, sandboxed) => {
  const s = await idleChat(kind, sandboxed);
  await call(router.runs.sendChat, { runId: s.runId, text: "/writer:writer go", skillId: s.withTool.id }, { context: s.context });
  const [run] = await s.context.db.select().from(runs).where(eq(runs.id, s.runId));
  expect(run?.snapshot?.tools.map((t) => t.toolId)).toContain("tool_new");
  const steps = await s.context.db.select().from(stepRuns).where(eq(stepRuns.runId, s.runId));
  expect(steps.find((r) => r.sessionId)?.resumeAfterSession?.sessionId).toBe(s.start.sessionId);
});
