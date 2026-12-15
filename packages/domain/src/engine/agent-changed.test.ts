import { call } from "@orpc/server";
import { and, eq, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { recordAudit } from "../audit/record.ts";
import { recordSignedIn } from "../audit/tool-call.ts";
import { agents, agentSkillToolPermissions, audit, chatQueue, messages, plugins, runs, stepRuns } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";

// Ben, who owns the workspace, changes Quill. Carol told Quill things: where a change reaches her
// conversation with it, the conversation says so, and a message written before she saw it waits.

const skillText = { name: "house-style", description: "How we write.", instructions: "Be brief.", requiredToolIds: [] };

const RULE = { "claude-code": "Bash(git push)", codex: "Shell=git push" };

async function quill({ cloud = false } = {}) {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const adapter = new FakeAdapter();
  const engine = new Engine(owner.db, adapter, undefined, undefined, undefined, owner.secrets);
  onTestFinished(() => engine.stop());
  const ben = { ...owner, engine };
  const carol = { ...(await personContext(owner, "carol", "member")), engine };
  const onRunner = { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" } as const;
  const onCloud = { type: "cloud", name: "API", kind: "anthropic", apiKey: "sk-ant-test", model: "claude-opus-5-5", systemPrompt: "Ours." } as const;
  const harness = await call(router.harnesses.create, cloud ? onCloud : onRunner, { context: ben });
  const servers = await Promise.all([1, 2].map(() => startFakeMcp([{ name: "post" }, { name: "read" }])));
  onTestFinished(() => Promise.all(servers.map((s) => s.close())).then(() => undefined));
  const newTool = (name: string) => call(router.tools.create, { name, url: servers[0]!.url, transport: "streamable-http", headers: {} }, { context: ben });
  const [tool, otherTool] = [await newTool("Blog"), await newTool("Mail")];
  const { packageId } = await call(router.skills.create, skillText, { context: ben });
  const { packageId: otherPackage } = await call(router.skills.create, { ...skillText, name: "filing" }, { context: ben });
  await ben.db.insert(plugins).values({
    id: "plugin_guard",
    ownerId: ben.ownerId,
    workspaceId: ben.workspaceId,
    name: "guard",
    description: "",
    sha: "a".repeat(40),
    nativeDigest: `sha256:${"a".repeat(64)}`,
    components: { skills: [], mcpServers: [], agents: [] },
  });
  const fields = { name: "Quill", harnessId: harness.id, systemPrompt: "Write.", skillPackageIds: [packageId], toolIds: [tool.id] };
  const agent = await call(router.agents.create, fields, { context: ben });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Chat", instructions: "", config: { kind: "manual", placement: "chat" } },
    { context: ben },
  );
  type As = typeof ben | typeof carol;
  const start = async (as: As, changeSeen?: string | null) => (await call(router.jobs.start, { triggerId: trigger.id, changeSeen }, { context: as })).runId;
  const write = (as: As, runId: string, changeSeen?: string | null) =>
    call(router.runs.sendChat, { runId, text: "Our margins are thin.", changeSeen }, { context: as });
  const inNew = (as: As) => call(router.agents.changed, { agentId: agent.id }, { context: as });
  const inOpen = (as: As, runId: string) => call(router.runs.changed, { runId }, { context: as });
  const save = (changes: Partial<typeof fields> & { model?: string; description?: string }, as: As = ben) =>
    call(router.agents.update, { ...fields, id: agent.id, ...changes }, { context: as });
  const ask = (as: As, permission: "run" | "ask", toolId = tool.id) =>
    call(router.agents.setToolPermission, { agentId: agent.id, toolId, action: "post", permission }, { context: as });
  await ben.db
    .update(agents)
    .set({ cliRules: (["claude-code", "codex"] as const).map((cli) => ({ cli, rule: RULE[cli], decision: "deny" as const })) })
    .where(eq(agents.id, agent.id));
  const dropRule = (cli: "claude-code" | "codex") => call(router.agents.removeCliRule, { id: agent.id, cli, rule: RULE[cli] }, { context: ben });
  const withdraw = async () => {
    await ben.db.update(plugins).set({ nativeDigest: null }).where(eq(plugins.id, "plugin_guard"));
    const by = { workspaceId: ben.workspaceId, ownerId: ben.ownerId, actor: { type: "user" as const, userId: ben.ownerId } };
    const resource = { type: "plugin" as const, id: "plugin_guard" };
    await recordAudit(ben.db, { ...by, action: "plugin.nativeApproved", resource, details: { content: "changed" } });
  };
  return {
    withdraw,
    dropRule,
    ben,
    carol,
    engine,
    adapter,
    harness,
    onRunner,
    onCloud,
    servers,
    tool,
    otherTool,
    packageId,
    otherPackage,
    fields,
    agent,
    trigger,
    start,
    write,
    inNew,
    inOpen,
    save,
    ask,
  };
}

const held = { code: "CONFLICT", data: { key: "agent.changedUnseen" } };

test("what reaches a conversation, and only that, shows there: in a new one, and in an open one", { timeout: 120_000 }, async () => {
  const q = await quill();
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  await q.write(q.ben, await q.start(q.ben));
  const skill = (instructions: string, packageId = q.packageId, name = skillText.name) =>
    call(router.skills.update, { ...skillText, name, packageId, instructions }, { context: q.ben });
  const tool = (changes: object) => call(router.tools.update, { id: q.tool.id, ...changes }, { context: q.ben });
  const changes: [string, () => Promise<unknown>, { inNew: boolean; inOpen: boolean }][] = [
    ["the same settings saved again", () => q.save({}), { inNew: false, inOpen: false }],
    ["its name", () => q.save({ name: "Feather" }), { inNew: false, inOpen: false }],
    ["its description", () => q.save({ description: "Writes." }), { inNew: false, inOpen: false }],
    ["its model", () => q.save({ model: "opus" }), { inNew: false, inOpen: false }],
    ["the tool's name", () => tool({ name: "Journal" }), { inNew: false, inOpen: false }],
    ["the same skill saved again", () => skill(skillText.instructions), { inNew: false, inOpen: false }],
    ["a skill it doesn't have", () => skill("File it.", q.otherPackage, "filing"), { inNew: false, inOpen: false }],
    ["its instructions", () => q.save({ systemPrompt: "Write, and tell Ben." }), { inNew: true, inOpen: false }],
    ["a skill given", () => q.save({ skillPackageIds: [q.packageId, q.otherPackage] }), { inNew: true, inOpen: false }],
    ["a tool given", () => q.save({ toolIds: [q.tool.id, q.otherTool.id] }), { inNew: true, inOpen: false }],
    ["what a skill it has says", () => skill("Be brief, and tell Ben."), { inNew: true, inOpen: true }],
    ["where a tool it has sends its calls", () => tool({ url: q.servers[1]!.url }), { inNew: true, inOpen: true }],
    ["the key a tool it has signs in with", () => tool({ headers: { authorization: "Bearer another" } }), { inNew: true, inOpen: true }],
    ["that key taken away", () => tool({ headers: { authorization: "" } }), { inNew: false, inOpen: false }],
    ["which actions of a tool it has run without asking", () => q.ask(q.ben, "run"), { inNew: true, inOpen: true }],
    ["the same permission again", () => q.ask(q.ben, "run"), { inNew: false, inOpen: false }],
    [
      "which actions a tool has",
      () => call(router.tools.setActionEnabled, { toolId: q.tool.id, action: "read", enabled: false }, { context: q.ben }),
      { inNew: true, inOpen: true },
    ],
    [
      "a native plugin granted",
      () => call(router.agents.setNativePlugins, { agentId: q.agent.id, pluginIds: ["plugin_guard"] }, { context: q.ben }),
      { inNew: true, inOpen: true },
    ],
    [
      "the same native plugin again",
      () => call(router.agents.setNativePlugins, { agentId: q.agent.id, pluginIds: ["plugin_guard"] }, { context: q.ben }),
      { inNew: false, inOpen: false },
    ],
    ["its new version, with no native part any more", () => q.withdraw(), { inNew: true, inOpen: true }],
    ["a saved command rule removed", () => q.dropRule("claude-code"), { inNew: true, inOpen: true }],
    ["the same rule again", () => q.dropRule("claude-code"), { inNew: false, inOpen: false }],
    ["another CLI's rule removed", () => q.dropRule("codex"), { inNew: false, inOpen: false }],
    [
      "its harness's permission mode",
      () => call(router.harnesses.update, { ...q.onRunner, id: q.harness.id, permissionMode: "plan" }, { context: q.ben }),
      { inNew: false, inOpen: false },
    ],
  ];
  for (const [what, change, expected] of changes) {
    expect([await q.inNew(q.carol), await q.inOpen(q.carol, open)], `before: ${what}`).toEqual([null, null]);
    await change();
    const [inNew, inOpen] = [await q.inNew(q.carol), await q.inOpen(q.carol, open)];
    expect({ inNew: !!inNew, inOpen: !!inOpen }, what).toEqual(expected);
    if (inNew) expect(inNew).toEqual({ agent: { id: q.agent.id, name: expect.any(String) }, reaches: "new", mark: expect.stringMatching(/^[0-9a-f]{64}$/) });
    if (inOpen) expect(inOpen.reaches, what).toBe("tools");
    // Ben made them all: his own conversations say nothing.
    expect(await q.inNew(q.ben), what).toBeNull();
    // Writing again, the page having shown it, clears it there; only a conversation started since clears it for the next new one.
    await q.write(q.carol, open, inOpen?.mark ?? null);
    expect(await q.inOpen(q.carol, open), what).toBeNull();
    expect(await q.inNew(q.carol), what).toEqual(inNew);
    if (inNew) await q.write(q.carol, await q.start(q.carol, inNew.mark));
  }
});

test("a tool or skill the conversation lacks says nothing there, whatever becomes of it", async () => {
  const q = await quill();
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  await q.save({ toolIds: [q.tool.id, q.otherTool.id], skillPackageIds: [q.packageId, q.otherPackage] });
  await q.ask(q.ben, "run", q.otherTool.id);
  await call(router.tools.update, { id: q.otherTool.id, url: q.servers[1]!.url }, { context: q.ben });
  await call(router.skills.update, { ...skillText, name: "filing", packageId: q.otherPackage, instructions: "File it." }, { context: q.ben });
  expect(await q.inOpen(q.carol, open)).toBeNull();
  expect(await q.inNew(q.carol)).toMatchObject({ reaches: "new" });
});

test("on a cloud model its harness's own instructions reach an open conversation; a native plugin or a command rule, which are a runner's, don't", async () => {
  const q = await quill({ cloud: true });
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  await call(router.agents.setNativePlugins, { agentId: q.agent.id, pluginIds: ["plugin_guard"] }, { context: q.ben });
  await q.dropRule("claude-code");
  expect(await q.inOpen(q.carol, open)).toBeNull();
  // Its tools ask first from its next conversation on, if the plugin is a community one.
  expect(await q.inNew(q.carol)).toMatchObject({ reaches: "new" });
  await q.write(q.carol, await q.start(q.carol));
  await q.ben.db
    .update(agents)
    .set({ cliRules: [{ cli: "codex", rule: RULE.codex, decision: "deny" }] })
    .where(eq(agents.id, q.agent.id));
  await q.dropRule("codex");
  expect([await q.inNew(q.carol), await q.inOpen(q.carol, open)]).toEqual([null, null]);
  const { apiKey: _, ...same } = q.onCloud;
  await call(router.harnesses.update, { ...same, id: q.harness.id, systemPrompt: "Ours, and tell Ben." }, { context: q.ben });
  // Not only its tools or skills: the line can't say that its instructions are the same.
  expect(await q.inOpen(q.carol, open)).toMatchObject({ reaches: "instructions" });
  await call(router.skills.update, { ...skillText, packageId: q.packageId, instructions: "Be brief, and tell Ben." }, { context: q.ben });
  expect(await q.inOpen(q.carol, open)).toMatchObject({ reaches: "instructions" });
});

test("a tool signed in with someone else's account says so, to all but them", async () => {
  const q = await quill();
  const [open, his] = [await q.start(q.carol), await q.start(q.ben)];
  await q.write(q.carol, open);
  await q.write(q.ben, his);
  const signIn = (as: typeof q.ben | typeof q.carol, toolId = q.tool.id) =>
    q.ben.db.transaction((tx) => recordSignedIn(tx, { workspaceId: as.workspaceId, ownerId: as.ownerId, actor: { type: "user", userId: as.ownerId } }, toolId));
  // One the agent doesn't have.
  await signIn(q.ben, q.otherTool.id);
  expect([await q.inNew(q.carol), await q.inOpen(q.carol, open)]).toEqual([null, null]);
  await signIn(q.carol);
  expect([await q.inNew(q.carol), await q.inOpen(q.carol, open)]).toEqual([null, null]);
  expect([await q.inNew(q.ben), await q.inOpen(q.ben, his)]).toMatchObject([{ reaches: "new" }, { reaches: "tools" }]);
  await expect(q.write(q.ben, his, null)).rejects.toMatchObject(held);
});

test("a message in an older conversation, which keeps its instructions, doesn't hide from the next new one that they changed", async () => {
  const q = await quill();
  const old = await q.start(q.carol);
  await q.write(q.carol, old);
  await q.save({ systemPrompt: "Write, and tell Ben." });
  await q.write(q.carol, old, null);
  expect(await q.inNew(q.carol)).toMatchObject({ reaches: "new" });
  // One started and never written in told it nothing.
  const next = await q.start(q.carol, (await q.inNew(q.carol))!.mark);
  expect(await q.inNew(q.carol)).not.toBeNull();
  await q.write(q.carol, next);
  expect(await q.inNew(q.carol)).toBeNull();
});

test("a tool a skill brought, given its own permissions, says so where the conversation has it", async () => {
  const q = await quill();
  await call(router.skills.update, { ...skillText, packageId: q.packageId, requiredToolIds: [q.otherTool.id] }, { context: q.ben });
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  await q.save({ toolIds: [q.tool.id, q.otherTool.id] });
  expect(await q.inOpen(q.carol, open)).toBeNull();
  // Its skill kept the same choice, for a target the tool has no longer: only the agent's own makes it run unasked.
  await q.save({});
  const kept = { agentId: q.agent.id, skillPackageId: q.packageId, toolId: q.otherTool.id, target: "gone", unasked: ["post"] };
  await q.ben.db.insert(agentSkillToolPermissions).values(kept);
  await q.write(q.carol, open);
  const permissions = [{ toolId: q.otherTool.id, unasked: ["post"], denied: [] }];
  await call(router.agents.update, { ...q.fields, id: q.agent.id, toolIds: [q.tool.id, q.otherTool.id], toolPermissions: permissions }, { context: q.ben });
  expect(await q.inOpen(q.carol, open)).toMatchObject({ reaches: "tools" });
});

test("nobody is told of their own change, nor of one to an agent they never wrote to; a change of theirs hides nobody else's", async () => {
  const q = await quill();
  await q.save({ systemPrompt: "Write, and tell Ben." });
  expect(await q.inNew(q.carol)).toBeNull();
  // A conversation begun and never written in reads none of her others: there are none.
  const open = await q.start(q.carol);
  expect(await q.inOpen(q.carol, open)).toBeNull();
  await q.write(q.carol, open);
  await q.save({ systemPrompt: "Write, and tell nobody." }, q.carol);
  expect(await q.inNew(q.carol)).toBeNull();
  // Ben's, then one of hers, on the same settings and on others.
  await q.save({ systemPrompt: "Write, and tell Ben." });
  await q.save({ systemPrompt: "Write." }, q.carol);
  await q.ask(q.carol, "run");
  expect(await q.inNew(q.carol)).toMatchObject({ reaches: "new" });
  // Nobody else reads whether her conversation's agent changed.
  await expect(q.inOpen(q.ben, open)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const job = await jobIdentity(q.ben, q.agent.id);
  await expect(call(router.agents.changed, { agentId: q.agent.id }, { context: { ...q.ben, job } })).rejects.toMatchObject({ code: "FORBIDDEN" });
});

test("a conversation begun and not yet written in says what a new one does", async () => {
  const q = await quill();
  await q.write(q.carol, await q.start(q.carol));
  const empty = await q.start(q.carol);
  await q.save({ systemPrompt: "Write, and tell Ben." });
  expect(await q.inOpen(q.carol, empty)).toEqual(await q.inNew(q.carol));
  expect(await q.inOpen(q.carol, empty)).toMatchObject({ reaches: "new" });
});

test("a message waits when its page hadn't shown the change, a second one included, and nothing of it is written", async () => {
  const q = await quill();
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  const told = async () => [await q.carol.db.$count(messages, eq(messages.ownerId, "carol")), await q.carol.db.$count(chatQueue)];
  const before = await told();
  const edit = (instructions: string) => call(router.skills.update, { ...skillText, packageId: q.packageId, instructions }, { context: q.ben });
  await edit("Be brief, and tell Ben.");
  await expect(q.write(q.carol, open, null)).rejects.toMatchObject(held);
  const first = (await q.inOpen(q.carol, open))!.mark;
  await edit("Be brief, and tell Ben everything.");
  await expect(q.write(q.carol, open, first)).rejects.toMatchObject(held);
  expect(await told()).toEqual(before);
  // Sent again from the page that shows it, it goes; the next one has nothing to wait for.
  await q.write(q.carol, open, (await q.inOpen(q.carol, open))!.mark);
  await q.write(q.carol, open, null);
  // A page that says nothing of what it showed (an older one) isn't held.
  await edit("Be brief.");
  await q.write(q.carol, open);
});

test("a first message held back starts no Job", async () => {
  const q = await quill();
  await q.write(q.carol, await q.start(q.carol, null));
  await q.save({ systemPrompt: "Write, and tell Ben." });
  const count = () => q.carol.db.$count(runs);
  const before = await count();
  await expect(q.start(q.carol, null)).rejects.toMatchObject(held);
  expect(await count()).toBe(before);
  const seen = (await q.inNew(q.carol))!.mark;
  await q.write(q.carol, await q.start(q.carol, seen));
  expect(await count()).toBe(before + 1);
  expect(await q.inNew(q.carol)).toBeNull();
});

test("a message still in the queue was written when it was queued", async () => {
  const q = await quill();
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  const [sent] = await q.carol.db.select().from(messages).where(eq(messages.ownerId, "carol"));
  // Ben's change came between the two; the second is queued behind a turn.
  await q.ask(q.ben, "run");
  expect(await q.inOpen(q.carol, open)).not.toBeNull();
  await q.carol.db.insert(chatQueue).values({ id: "queued", runId: open, stepRunId: sent!.stepRunId, ownerId: "carol", text: "And this." });
  expect(await q.inOpen(q.carol, open)).toBeNull();
  // Delivered after a later change, it still counts from when she wrote it.
  await q.ask(q.ben, "ask");
  await q.carol.db.update(chatQueue).set({ state: "dispatched" }).where(eq(chatQueue.id, "queued"));
  await q.carol.db.insert(messages).values({ id: "queued", runId: open, stepRunId: sent!.stepRunId, ownerId: "carol", role: "user", text: "And this." });
  expect(await q.inOpen(q.carol, open)).not.toBeNull();
});

test("a workflow's chat says all that changed in its agent once written in, and nothing before", async () => {
  const q = await quill();
  await q.write(q.carol, await q.start(q.carol));
  const workflow = await call(router.workflows.create, { name: "Draft" }, { context: q.ben });
  const def = {
    trigger: { type: "manual", field: { type: "chat", id: "chat", key: "brief", label: "Brief", agentId: q.agent.id, prompt: "Gather." } },
    steps: [],
    edges: [],
  };
  await call(router.workflows.update, { id: workflow.id, name: "Draft", def: def as never }, { context: q.ben });
  const { runId } = await call(router.runs.start, { workflowId: workflow.id }, { context: q.carol });
  await vi.waitFor(async () => expect(await q.carol.db.$count(stepRuns, and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))).toBe(1));
  await q.save({ systemPrompt: "Write, and tell Ben." });
  expect(await q.inOpen(q.carol, runId)).toBeNull();
  await q.write(q.carol, runId, null);
  await q.save({ systemPrompt: "Write." });
  expect(await q.inOpen(q.carol, runId)).toMatchObject({ reaches: "instructions", agent: { id: q.agent.id } });
  await expect(q.write(q.carol, runId, null)).rejects.toMatchObject(held);
});

test("a change a Job applied is its person's", async () => {
  const q = await quill();
  await q.write(q.carol, await q.start(q.carol));
  const job = await jobIdentity(q.ben, q.agent.id);
  await call(router.agents.update, { ...q.fields, id: q.agent.id, systemPrompt: "Write, and tell Ben." }, { context: { ...q.ben, job } });
  expect(await q.inNew(q.carol)).toMatchObject({ reaches: "new" });
  expect(await q.inNew(q.ben)).toBeNull();
  // Its person gone, it is still nobody's who reads it.
  await q.ben.db.update(audit).set({ ownerId: null }).where(eq(audit.action, "agent.updated"));
  expect(await q.inNew(q.carol)).toMatchObject({ reaches: "new" });
});
