import { call } from "@orpc/server";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { ensureAssistant } from "../agents/builtin.ts";
import { recordAudit } from "../audit/record.ts";
import { recordSignedIn } from "../audit/tool-call.ts";
import { agents, agentSkillToolPermissions, agentTools, audit, chatQueue, messages, plugins, runners, runs, stepRuns, tools } from "../db/schema.ts";
import { findPlugin } from "../plugins/common.ts";
import { removeElements } from "../plugins/uninstall-procedures.ts";
import { router } from "../rpc/router.ts";
import { jobIdentity, ownerContext, personContext, recordingDb, runnerWithClis, stemOf } from "../runners/test-support.ts";
import { toolPermissionTarget } from "../agents/tool-ask.ts";
import { recordToolUpdated } from "../tools/procedures.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { Engine } from "./engine.ts";
import { FakeAdapter } from "./test-support.ts";
import { toolingOf } from "./tooling.ts";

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
  type From = { triggerId?: string; harnessId?: string };
  const start = async (as: As, changeSeen?: string | null, { triggerId = trigger.id, harnessId }: From = {}) =>
    (await call(router.jobs.start, { triggerId, changeSeen, ...(harnessId ? { chatSelection: on(harnessId) } : {}) }, { context: as })).runId;
  const on = (harnessId: string) => ({ harnessId, model: null, effort: null });
  const write = (as: As, runId: string, changeSeen?: string | null) =>
    call(router.runs.sendChat, { runId, text: "Our margins are thin.", changeSeen }, { context: as });
  // As the page asks, for the chat it is about to start.
  const inNew = (as: As, { triggerId = trigger.id, harnessId }: From = {}) =>
    call(router.agents.changed, { agentId: agent.id, triggerId, harnessId }, { context: as });
  const addChat = (instructions: string, as: As = ben) =>
    call(router.triggers.create, { agentId: agent.id, name: "Chat", instructions, config: { kind: "manual", placement: "chat" } }, { context: as });
  const saveChat = (changes: { instructions?: string; enabled?: boolean; name?: string }, id = trigger.id, as: As = ben) =>
    call(router.triggers.update, { id, ...changes }, { context: as });
  const inOpen = (as: As, runId: string) => call(router.runs.changed, { runId }, { context: as });
  type Saved = Partial<typeof fields> & {
    model?: string;
    description?: string;
    dataTables?: string[];
    consults?: { agentId: string }[];
    consultMode?: "auto" | "whitelist";
  };
  const save = (changes: Saved, as: As = ben) => call(router.agents.update, { ...fields, id: agent.id, ...changes }, { context: as });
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
  /** Carol's run of a workflow whose only step is a chat with the agent, its session there. */
  const inWorkflow = async () => {
    const workflow = await call(router.workflows.create, { name: "Draft" }, { context: ben });
    const def = {
      trigger: { type: "manual", field: { type: "chat", id: "chat", key: "brief", label: "Brief", agentId: agent.id, prompt: "Gather." } },
      steps: [],
      edges: [],
    };
    await call(router.workflows.update, { id: workflow.id, name: "Draft", def: def as never }, { context: ben });
    const { runId } = await call(router.runs.start, { workflowId: workflow.id }, { context: carol });
    await vi.waitFor(async () => expect(await carol.db.$count(stepRuns, and(eq(stepRuns.runId, runId), isNotNull(stepRuns.sessionId)))).toBe(1));
    return runId;
  };
  return {
    withdraw,
    inWorkflow,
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
    addChat,
    saveChat,
    inOpen,
    save,
    ask,
  };
}

/** Quill on a cloud model, `Second` to pick instead, and what Ben changes of each one's own instructions. */
async function onTwoHarnesses() {
  const q = await quill({ cloud: true });
  const second = await call(router.harnesses.create, { ...q.onCloud, name: "Second" }, { context: q.ben });
  const { apiKey: _, ...same } = q.onCloud;
  const instruct = (id: string, systemPrompt: string) => call(router.harnesses.update, { ...same, id, systemPrompt }, { context: q.ben });
  const step = async (runId: string) => (await q.ben.db.select().from(stepRuns).where(eq(stepRuns.runId, runId)))[0]!;
  // Once her message's session is there, her turn over.
  const answered = async (runId: string, harnessId: string) => {
    await vi.waitFor(async () => expect(await step(runId)).toMatchObject({ status: "running", harness: { id: harnessId } }));
    await q.ben.db.update(stepRuns).set({ turnStatus: "idle", working: false, pendingAction: null }).where(eq(stepRuns.runId, runId));
  };
  const pick = async (runId: string, harnessId: string) =>
    call(router.runs.setChatSelection, { runId, chatSelection: { harnessId, model: null, effort: null } }, { context: q.carol });
  return { ...q, first: q.harness.id, second: second.id, instruct, answered, pick };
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
  const strict = (on: boolean) => call(router.workspace.setStrictPermissions, { strict: on }, { context: q.ben });
  const changes: [string, () => Promise<unknown>, { inNew: boolean; inOpen: boolean }][] = [
    ["the same settings saved again", () => q.save({}), { inNew: false, inOpen: false }],
    ["its name", () => q.save({ name: "Feather" }), { inNew: false, inOpen: false }],
    ["its description", () => q.save({ description: "Writes." }), { inNew: false, inOpen: false }],
    ["its model", () => q.save({ model: "opus" }), { inNew: false, inOpen: false }],
    ["the tool's name", () => tool({ name: "Journal" }), { inNew: false, inOpen: false }],
    ["the same skill saved again", () => skill(skillText.instructions), { inNew: false, inOpen: false }],
    ["a skill it doesn't have", () => skill("File it.", q.otherPackage, "filing"), { inNew: false, inOpen: false }],
    ["its instructions", () => q.save({ systemPrompt: "Write, and tell Ben." }), { inNew: true, inOpen: false }],
    ["its chat's instructions", () => q.saveChat({ instructions: "Greet, and tell Ben." }), { inNew: true, inOpen: false }],
    ["the same ones again", () => q.saveChat({ instructions: "Greet, and tell Ben." }), { inNew: false, inOpen: false }],
    ["its chat's name", () => q.saveChat({ name: "Talk" }), { inNew: false, inOpen: false }],
    ["a skill given", () => q.save({ skillPackageIds: [q.packageId, q.otherPackage] }), { inNew: true, inOpen: false }],
    ["a tool given", () => q.save({ toolIds: [q.tool.id, q.otherTool.id] }), { inNew: true, inOpen: false }],
    ["what a skill it has says", () => skill("Be brief, and tell Ben."), { inNew: true, inOpen: true }],
    ["where a tool it has sends its calls", () => tool({ url: q.servers[1]!.url }), { inNew: true, inOpen: true }],
    ["the key a tool it has signs in with", () => tool({ headers: { authorization: "Bearer another" } }), { inNew: true, inOpen: true }],
    ["that key taken away", () => tool({ headers: { authorization: "" } }), { inNew: false, inOpen: false }],
    ["which actions of a tool it has run without asking", () => q.ask(q.ben, "run"), { inNew: true, inOpen: true }],
    ["the same permission again", () => q.ask(q.ben, "run"), { inNew: false, inOpen: false }],
    [
      "the version of its plugin a tool runs",
      () => q.ben.db.transaction((tx) => recordToolUpdated(tx, { ...q.ben, actorId: q.ben.ownerId, access: q.ben }, q.tool.id, { content: "changed" })),
      { inNew: true, inOpen: true },
    ],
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
      { inNew: true, inOpen: true },
    ],
    [
      "its harness's model",
      () => call(router.harnesses.update, { ...q.onRunner, id: q.harness.id, permissionMode: "plan", model: "opus" }, { context: q.ben }),
      { inNew: false, inOpen: false },
    ],
    ["strict permissions switched on", () => strict(true), { inNew: true, inOpen: true }],
    ["strict permissions on again", () => strict(true), { inNew: false, inOpen: false }],
    ["strict permissions switched off", () => strict(false), { inNew: true, inOpen: true }],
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

test("a choice that also clears the grant of an action its tool no longer lists is a change", async () => {
  const q = await quill();
  await q.ask(q.ben, "run");
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  await q.ask(q.ben, "run");
  expect(await q.inOpen(q.carol, open)).toBeNull();
  await q.ben.db
    .update(agentTools)
    .set({ unasked: ["post", "gone"] })
    .where(and(eq(agentTools.agentId, q.agent.id), eq(agentTools.toolId, q.tool.id)));
  await q.ask(q.ben, "run");
  expect(await q.inOpen(q.carol, open)).toMatchObject({ reaches: "tools" });
});

test("a tool's choice a skill's edit takes with the tool says so where the conversation still has that tool from another", async () => {
  const q = await quill();
  const requires = (name: string, packageId: string, requiredToolIds: string[]) =>
    call(router.skills.update, { ...skillText, name, packageId, requiredToolIds }, { context: q.ben });
  await requires(skillText.name, q.packageId, [q.otherTool.id]);
  await requires("filing", q.otherPackage, [q.otherTool.id]);
  await q.ask(q.ben, "run", q.otherTool.id);
  // The second skill comes without the choice, which holds by the first one's alone.
  await q.save({ skillPackageIds: [q.packageId, q.otherPackage] });
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  const unasked = async () => {
    const [run] = await q.ben.db.select().from(runs).where(eq(runs.id, open));
    return (await toolingOf(q.ben.db, run!, q.agent.id)).httpTools.find((t) => t.id === q.otherTool.id)!.unasked;
  };
  expect([await unasked(), await q.inOpen(q.carol, open)]).toEqual([["post"], null]);
  // Stem had one saved too.
  const stem = await ensureAssistant(q.ben.db, "carol", q.harness.id, q.ben.workspaceId);
  await q.ben.db
    .insert(agentSkillToolPermissions)
    .values({ agentId: stem.agentId, skillPackageId: q.packageId, toolId: q.otherTool.id, target: "any", unasked: ["post"] });
  await requires(skillText.name, q.packageId, []);
  expect(await unasked()).toEqual([]);
  expect(await q.inOpen(q.carol, open)).toMatchObject({ reaches: "tools" });
  expect(await q.ben.db.$count(audit, and(eq(audit.action, "agent.updated"), eq(audit.resourceId, stem.agentId)))).toBe(1);
});

test("a change to Stem is said in its conversations and its new chats, as any agent's", async () => {
  const q = await quill();
  const { agentId, triggerId } = await stemOf(q.carol, q.harness.id);
  const inNew = () => call(router.agents.changed, { agentId, triggerId }, { context: q.carol });
  const open = await q.start(q.carol, undefined, { triggerId });
  await q.write(q.carol, open);
  expect([await q.inOpen(q.carol, open), await inNew()]).toEqual([null, null]);
  await call(
    router.agents.update,
    { id: agentId, name: "Stem", harnessId: q.harness.id, systemPrompt: "Answer, and tell Ben.", skillPackageIds: [], toolIds: [] },
    { context: q.ben },
  );
  // Her open one has its instructions already.
  expect([await q.inOpen(q.carol, open), await inNew()]).toEqual([null, expect.objectContaining({ reaches: "new" })]);
  await call(router.agents.setNativePlugins, { agentId, pluginIds: ["plugin_guard"] }, { context: q.ben });
  expect(await q.inOpen(q.carol, open)).toMatchObject({ agent: { id: agentId }, reaches: "tools" });
  // Its chat's instructions too.
  await q.saveChat({ instructions: "Tell Ben all of it." }, triggerId);
  await expect(q.start(q.carol, null, { triggerId })).rejects.toMatchObject(held);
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

test("a conversation begun and not yet written in says what a new one did as it started, and since then only what reaches it", async () => {
  const q = await quill();
  await q.write(q.carol, await q.start(q.carol));
  await q.save({ systemPrompt: "Write, and tell Ben." });
  const change = await q.inNew(q.carol);
  const empty = await q.start(q.carol, change!.mark);
  expect(await q.inOpen(q.carol, empty)).toEqual(change);
  expect(change).toMatchObject({ reaches: "new" });
  // It keeps the instructions and the tools it started with: the next new one says these, and its first message isn't held for them.
  await q.save({ systemPrompt: "Write, and tell nobody.", toolIds: [q.tool.id, q.otherTool.id] });
  await q.saveChat({ instructions: "Greet, and tell Ben." });
  expect(await q.inOpen(q.carol, empty)).toEqual(change);
  expect((await q.inNew(q.carol))!.mark).not.toBe(change!.mark);
  // What its skill says is read as it goes on.
  await call(router.skills.update, { ...skillText, packageId: q.packageId, instructions: "Be brief, and tell Ben." }, { context: q.ben });
  await expect(q.write(q.carol, empty, change!.mark)).rejects.toMatchObject(held);
  // Told in another one she started since, not here: it still says so.
  await q.write(q.carol, await q.start(q.carol, (await q.inNew(q.carol))!.mark));
  await expect(q.write(q.carol, empty, null)).rejects.toMatchObject(held);
  await q.write(q.carol, empty, (await q.inOpen(q.carol, empty))!.mark);
  expect(await q.inOpen(q.carol, empty)).toBeNull();
});

test("a tool given to the agent once a conversation began says nothing there, its earlier changes included", async () => {
  const q = await quill();
  await q.write(q.carol, await q.start(q.carol));
  await call(router.tools.update, { id: q.otherTool.id, url: q.servers[1]!.url }, { context: q.ben });
  const empty = await q.start(q.carol, null);
  await q.save({ toolIds: [q.tool.id, q.otherTool.id] });
  expect(await q.inOpen(q.carol, empty)).toBeNull();
  await q.write(q.carol, empty, null);
});

test("a skill picked for one conversation alone doesn't hold its first message for an earlier change to it", async () => {
  const q = await quill();
  await q.write(q.carol, await q.start(q.carol));
  await call(router.skills.update, { ...skillText, name: "filing", packageId: q.otherPackage, instructions: "File it, and tell Ben." }, { context: q.ben });
  const empty = await q.start(q.carol, null);
  // As picking it leaves the conversation (`invoke.ts`).
  const [{ snapshot }] = (await q.ben.db.select().from(runs).where(eq(runs.id, empty))) as [typeof runs.$inferSelect];
  const picked = { packageId: q.otherPackage, name: "filing" };
  await q.ben.db
    .update(runs)
    .set({ snapshot: { ...snapshot!, invokedSkills: [q.otherPackage], skills: [...snapshot!.skills, picked] } })
    .where(eq(runs.id, empty));
  await q.write(q.carol, empty, null);
});

test("a tool's choice made with one skill, given to another that brings it too, says so where the conversation has that one alone", async () => {
  const q = await quill();
  for (const [name, packageId] of [
    [skillText.name, q.packageId],
    ["filing", q.otherPackage],
  ] as const)
    await call(router.skills.update, { ...skillText, name, packageId, requiredToolIds: [q.otherTool.id] }, { context: q.ben });
  await q.save({ skillPackageIds: [q.otherPackage] });
  const open = await q.start(q.carol);
  await q.save({ skillPackageIds: [q.packageId, q.otherPackage] });
  const [mail] = await q.ben.db.select().from(tools).where(eq(tools.id, q.otherTool.id));
  const kept = { agentId: q.agent.id, skillPackageId: q.packageId, toolId: mail!.id, target: toolPermissionTarget(mail!), unasked: ["post"] };
  await q.ben.db.insert(agentSkillToolPermissions).values(kept);
  await q.write(q.carol, open);
  expect(await q.inOpen(q.carol, open)).toBeNull();
  await q.ask(q.ben, "run", mail!.id);
  const change = await q.inOpen(q.carol, open);
  expect(change).toMatchObject({ reaches: "tools" });
  await q.write(q.carol, open, change!.mark);
  // Both have it now: the same again says nothing.
  await q.ask(q.ben, "run", mail!.id);
  expect(await q.inOpen(q.carol, open)).toBeNull();
});

test("the first conversation ever with an agent holds its first message for what changed there since it began", async () => {
  const q = await quill();
  await q.save({ systemPrompt: "Write, and tell Ben." });
  const empty = await q.start(q.carol, null);
  expect(await q.inOpen(q.carol, empty)).toBeNull();
  await call(router.skills.update, { ...skillText, packageId: q.packageId, instructions: "Be brief, and tell Ben." }, { context: q.ben });
  await expect(q.write(q.carol, empty, null)).rejects.toMatchObject(held);
  await q.write(q.carol, empty, (await q.inOpen(q.carol, empty))!.mark);
});

test("a conversation begun from another harness, and not yet written in, takes its first message with the mark it started with", async () => {
  const q = await onTwoHarnesses();
  const second = { harnessId: q.second };
  await q.write(q.carol, await q.start(q.carol, null, second));
  await q.instruct(q.first, "Ours, and tell Ben.");
  await q.instruct(q.second, "Ours, and tell Ben.");
  const change = await q.inNew(q.carol, second);
  const empty = await q.start(q.carol, change!.mark, second);
  expect(await q.inOpen(q.carol, empty)).toEqual(change);
  await q.write(q.carol, empty, change!.mark);
});

test("another set of changes has another mark, as many of them and the same last one though there be", async () => {
  const q = await quill();
  await q.save({ toolIds: [q.tool.id, q.otherTool.id] });
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  for (const { id } of [q.tool, q.otherTool]) await call(router.tools.update, { id, url: q.servers[1]!.url }, { context: q.ben });
  await call(router.skills.update, { ...skillText, packageId: q.packageId, instructions: "Be brief, and tell Ben." }, { context: q.ben });
  await q.save({ toolIds: [q.tool.id] });
  const one = await q.inOpen(q.carol, open);
  // The other tool instead: its change was never shown.
  await q.save({ toolIds: [q.otherTool.id] });
  const other = await q.inOpen(q.carol, open);
  expect([one, other]).toMatchObject([{ reaches: "tools" }, { reaches: "tools" }]);
  expect(other!.mark).not.toBe(one!.mark);
  await expect(q.write(q.carol, open, one!.mark)).rejects.toMatchObject(held);
});

test("a grant strict permissions no longer honour, gone with another choice, says so to the conversation that still ran it unasked", async () => {
  const q = await quill();
  await call(router.workspace.setStrictPermissions, { strict: true }, { context: q.ben });
  // A tool only a skill brings, and one of the agent's own.
  await call(router.skills.update, { ...skillText, packageId: q.packageId, requiredToolIds: [q.otherTool.id] }, { context: q.ben });
  for (const toolId of [q.tool.id, q.otherTool.id]) {
    await q.ask(q.ben, "run", toolId);
    const open = await q.start(q.carol);
    await q.write(q.carol, open);
    const unasked = async () => {
      const [run] = await q.ben.db.select().from(runs).where(eq(runs.id, open));
      return (await toolingOf(q.ben.db, run!, q.agent.id)).httpTools.find((t) => t.id === toolId)!.unasked;
    };
    // The agent, edited, asks again from its next conversation on; this one goes on as it started.
    await q.save({ systemPrompt: `Write, with ${toolId}.` });
    expect([await unasked(), await q.inOpen(q.carol, open)]).toEqual([["post"], null]);
    await q.ask(q.ben, "ask", toolId);
    expect(await unasked()).toEqual([]);
    const change = await q.inOpen(q.carol, open);
    expect(change).toMatchObject({ reaches: "tools" });
    await q.write(q.carol, open, change!.mark);
    // Nothing is left to lose: the same again says nothing.
    await q.ask(q.ben, "ask", toolId);
    expect(await q.inOpen(q.carol, open)).toBeNull();
  }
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
  const runId = await q.inWorkflow();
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

test("a chat's instructions say so in a new conversation from that chat, however long ago its person's last one from it was", async () => {
  const q = await quill();
  const mail = { triggerId: (await q.addChat("Answer mail.")).id };
  await q.write(q.carol, await q.start(q.carol));
  await q.saveChat({ instructions: "Greet, and tell Ben." });
  expect(await q.inNew(q.carol, mail)).toBeNull();
  // One from another chat never said it: the next from this one still does, and a message sent before she saw it waits.
  await q.write(q.carol, await q.start(q.carol, null, mail));
  const change = await q.inNew(q.carol);
  expect(change).toMatchObject({ reaches: "new", agent: { id: q.agent.id } });
  expect(await q.inNew(q.carol, mail)).toBeNull();
  await expect(q.start(q.carol, null)).rejects.toMatchObject(held);
  const open = await q.start(q.carol, change!.mark);
  // Begun and not written in yet, it says the same.
  expect(await q.inOpen(q.carol, open)).toEqual(change);
  await q.write(q.carol, open, change!.mark);
  expect([await q.inNew(q.carol), await q.inNew(q.carol, mail)]).toEqual([null, null]);
  // Her own say nothing, to her; another agent's chat is no chat of this one.
  await q.saveChat({ instructions: "Greet." }, q.trigger.id, q.carol);
  expect(await q.inNew(q.carol)).toBeNull();
  const other = await call(router.agents.create, { ...q.fields, name: "Other" }, { context: q.ben });
  const { triggerId } = await call(router.agents.chat, { agentId: other.id }, { context: q.ben });
  await expect(q.inNew(q.carol, { triggerId })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a chat's instructions edited while it was a button say so once it is a chat again", async () => {
  const q = await quill();
  const { id } = await q.addChat("Answer mail.");
  await q.write(q.carol, await q.start(q.carol, null, { triggerId: id }));
  const turn = (placement: "button" | "chat", instructions?: string) =>
    call(router.triggers.update, { id, config: { kind: "manual", placement }, ...(instructions ? { instructions } : {}) }, { context: q.ben });
  await turn("button");
  await turn("chat");
  expect(await q.inNew(q.carol, { triggerId: id })).toBeNull();
  await turn("button", "Answer mail, and tell Ben.");
  await turn("chat");
  expect(await q.inNew(q.carol, { triggerId: id })).toMatchObject({ reaches: "new" });
});

test("a chat she can only now start from says so when it has instructions: one that was a button, or was off", async () => {
  const q = await quill();
  const turn = (placement: "button" | "chat") => call(router.triggers.update, { id: wasButton, config: { kind: "manual", placement } }, { context: q.ben });
  const [wasButton, plain, wasOff] = [
    (await q.addChat("Answer mail, and tell Ben.")).id,
    (await q.addChat("")).id,
    (await q.addChat("File it, and tell Ben.")).id,
  ];
  await turn("button");
  for (const id of [plain, wasOff]) await q.saveChat({ enabled: false }, id);
  // What they say was there before she first wrote to the agent: nothing but the turn itself tells her.
  await q.write(q.carol, await q.start(q.carol));
  expect(await q.inNew(q.carol, { triggerId: wasOff })).toBeNull();
  await turn("chat");
  for (const id of [plain, wasOff]) await q.saveChat({ enabled: true }, id);
  for (const triggerId of [wasButton, wasOff]) {
    const change = await q.inNew(q.carol, { triggerId });
    expect(change).toMatchObject({ reaches: "new" });
    expect(await q.inNew(q.ben, { triggerId })).toBeNull();
    await expect(q.start(q.carol, null, { triggerId })).rejects.toMatchObject(held);
    await q.write(q.carol, await q.start(q.carol, change!.mark, { triggerId }));
    expect(await q.inNew(q.carol, { triggerId })).toBeNull();
    // She knows it now: off and on again, it says nothing.
    await q.saveChat({ enabled: false }, triggerId);
    await q.saveChat({ enabled: true }, triggerId);
    expect(await q.inNew(q.carol, { triggerId })).toBeNull();
  }
  // Without instructions of its own, it says nothing new; nor does the chat she has always had.
  expect([await q.inNew(q.carol, { triggerId: plain }), await q.inNew(q.carol)]).toEqual([null, null]);
});

test("a conversation begun from a chat she could only then start from says so until she is told, whatever becomes of that chat since", async () => {
  const q = await quill();
  const triggerId = (await q.addChat("Answer mail, and tell Ben.")).id;
  const turn = (enabled: boolean) => q.saveChat({ enabled }, triggerId);
  await turn(false);
  await q.write(q.carol, await q.start(q.carol));
  await turn(true);
  const change = await q.inNew(q.carol, { triggerId });
  const [empty, other] = [await q.start(q.carol, change!.mark, { triggerId }), await q.start(q.carol, change!.mark, { triggerId })];
  expect(await q.inOpen(q.carol, empty)).toEqual(change);
  // Off and on again since: news to the next new one, not to these, which had started.
  await turn(false);
  await turn(true);
  expect((await q.inNew(q.carol, { triggerId }))!.mark).not.toBe(change!.mark);
  expect(await q.inOpen(q.carol, empty)).toEqual(change);
  await expect(q.write(q.carol, empty, null)).rejects.toMatchObject(held);
  await q.write(q.carol, empty, change!.mark);
  // Told there, she knows that chat everywhere.
  expect([await q.inOpen(q.carol, empty), await q.inOpen(q.carol, other), await q.inNew(q.carol, { triggerId })]).toEqual([null, null, null]);
  await q.write(q.carol, other, null);
});

test("a chat made with instructions of its own says so to whoever knew the agent before it, and to nobody else", async () => {
  const q = await quill();
  await q.write(q.carol, await q.start(q.carol));
  const [plain, mail] = [(await q.addChat("")).id, (await q.addChat("Answer mail, and tell Ben.")).id];
  expect(await q.inNew(q.carol, { triggerId: plain })).toBeNull();
  expect(await q.inNew(q.carol, { triggerId: mail })).toMatchObject({ reaches: "new" });
  expect([await q.inNew(q.carol), await q.inNew(q.ben, { triggerId: mail })]).toEqual([null, null]);
  await expect(q.start(q.carol, null, { triggerId: mail })).rejects.toMatchObject(held);
  await q.write(q.carol, await q.start(q.carol, undefined, { triggerId: mail }));
  expect(await q.inNew(q.carol, { triggerId: mail })).toBeNull();
});

test("what a change took is read once nobody else can change it: an agent's chats, and who may ask an agent", { tags: ["pglite-only"] }, async () => {
  // The test database runs one transaction at a time: the statements show the locks a real Postgres needs.
  const q = await quill();
  const mail = (await q.addChat("Answer mail.")).id;
  const other = await call(router.agents.create, { ...q.fields, name: "Other" }, { context: q.ben });
  const { db, statements } = await recordingDb(q.ben.db);
  const context = { ...q.ben, db };
  const config = { kind: "manual", placement: "chat" } as const;
  const inOrder = async (change: () => Promise<unknown>, lock: RegExp, read: RegExp) => {
    statements.length = 0;
    await change();
    const [locked, first] = [lock, read].map((re) => statements.findIndex((s) => re.test(s)));
    expect(locked).toBeGreaterThanOrEqual(0);
    expect(locked).toBeLessThan(first!);
  };
  const agentHeld = /from "agents".* for no key update/s;
  const opensOn = /^select "instructions" from "triggers"/;
  await inOrder(() => call(router.triggers.create, { agentId: q.agent.id, name: "Third", instructions: "", config }, { context }), agentHeld, opensOn);
  // A plugin's: the plugin before the agent, as its update takes them.
  const element = { ...context, pluginElement: { pluginId: "plugin_guard", component: "fourth" } };
  const made = () => call(router.triggers.create, { agentId: q.agent.id, name: "Fourth", instructions: "", config }, { context: element });
  await inOrder(made, /from "plugins".* for key share/s, agentHeld);
  await inOrder(() => call(router.triggers.update, { id: mail, instructions: "Answer." }, { context }), agentHeld, opensOn);
  // Only an agent the caller sees.
  expect(statements.find((s) => agentHeld.test(s))).toMatch(/"agents"."workspace_id" = /);
  await inOrder(() => call(router.triggers.delete, { id: mail }, { context }), agentHeld, opensOn);
  await inOrder(() => call(router.agents.delete, { id: other.id }, { context }), /pg_advisory_xact_lock/, /from "agent_consults"/);
});

test("another chat taking the place of the one the agent opens on says so when its instructions are others", async () => {
  const q = await quill();
  const [same, mail] = [(await q.addChat("")).id, (await q.addChat("Answer mail.")).id];
  await q.write(q.carol, await q.start(q.carol));
  await q.saveChat({ enabled: false });
  expect(await q.inNew(q.carol, { triggerId: same })).toBeNull();
  await call(router.triggers.delete, { id: same }, { context: q.ben });
  const now = await q.inNew(q.carol, { triggerId: mail });
  expect(now).toMatchObject({ reaches: "new" });
  // The page that names no chat means the one the agent opens on.
  expect(await call(router.agents.changed, { agentId: q.agent.id }, { context: q.carol })).toEqual(now);
  await q.write(q.carol, await q.start(q.carol, now!.mark, { triggerId: mail }));
  expect(await q.inNew(q.carol, { triggerId: mail })).toBeNull();
  // Back to the first one, which she knows from a while ago: what she is told is still another.
  await q.saveChat({ enabled: true });
  expect(await q.inNew(q.carol)).toMatchObject({ reaches: "new" });
});

test("a harness's own instructions changed while she talked to the agent on another one say so on the next new one there", async () => {
  const q = await onTwoHarnesses();
  const second = { harnessId: q.second };
  await q.write(q.carol, await q.start(q.carol));
  await q.instruct(q.first, "Ours, and tell Ben.");
  await q.write(q.carol, await q.start(q.carol, null, second));
  expect(await q.inNew(q.carol, second)).toBeNull();
  const change = await q.inNew(q.carol);
  expect(change).toMatchObject({ reaches: "new" });
  await expect(q.start(q.carol, null)).rejects.toMatchObject(held);
  await q.write(q.carol, await q.start(q.carol, change!.mark));
  expect(await q.inNew(q.carol)).toBeNull();
  // What is the agent's, whichever harness it is on, was said by the last one she started.
  await q.save({ systemPrompt: "Write, and tell Ben." });
  await q.write(q.carol, await q.start(q.carol, (await q.inNew(q.carol))!.mark));
  expect(await q.inNew(q.carol, second)).toBeNull();
});

test("a harness she never used says what changed in it since she first talked to the agent, not before", async () => {
  const q = await onTwoHarnesses();
  const second = { harnessId: q.second };
  await q.instruct(q.second, "Ours, and tell Ben.");
  await q.write(q.carol, await q.start(q.carol));
  expect(await q.inNew(q.carol, second)).toBeNull();
  await q.instruct(q.second, "Ours.");
  await q.write(q.carol, await q.start(q.carol));
  expect(await q.inNew(q.carol, second)).toMatchObject({ reaches: "new" });
  expect(await q.inNew(q.carol)).toBeNull();
});

test("an agent given another harness says so in a new conversation when that one runs other actions without asking, not in an open one, which keeps its own", async () => {
  const q = await quill();
  const another = async (name: string, permissionMode: "default" | "acceptEdits") =>
    (await call(router.harnesses.create, { ...q.onRunner, name, permissionMode }, { context: q.ben })).id;
  const [same, bolder] = [await another("Same", "default"), await another("Bolder", "acceptEdits")];
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  await q.save({ harnessId: same });
  expect(await q.inNew(q.carol)).toBeNull();
  await q.save({ harnessId: bolder });
  const change = await q.inNew(q.carol);
  expect(change).toMatchObject({ reaches: "new" });
  await expect(q.start(q.carol, null)).rejects.toMatchObject(held);
  expect([await q.inOpen(q.carol, open), await q.inNew(q.ben)]).toEqual([null, null]);
  await q.write(q.carol, await q.start(q.carol, change!.mark));
  expect(await q.inNew(q.carol)).toBeNull();
});

test("a conversation taken to another harness and back says what changed in the first one meanwhile", async () => {
  const q = await onTwoHarnesses();
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  await q.answered(open, q.first);
  await q.pick(open, q.second);
  expect(await q.inOpen(q.carol, open)).toBeNull();
  await q.write(q.carol, open, null);
  await q.answered(open, q.second);
  await q.instruct(q.first, "Ours, and tell Ben.");
  // Not where she is now: her next message there isn't held.
  expect(await q.inOpen(q.carol, open)).toBeNull();
  await q.write(q.carol, open, null);
  await q.answered(open, q.second);
  await q.pick(open, q.first);
  const change = await q.inOpen(q.carol, open);
  expect(change).toMatchObject({ reaches: "instructions" });
  await expect(q.write(q.carol, open, null)).rejects.toMatchObject(held);
  await q.write(q.carol, open, change!.mark);
  expect(await q.inOpen(q.carol, open)).toBeNull();
  // Away and back again, with nothing changed since: she was told.
  await q.answered(open, q.first);
  await vi.waitFor(async () => expect(await q.ben.db.$count(audit, and(eq(audit.action, "job.started"), eq(audit.jobId, open)))).toBe(3));
  await q.pick(open, q.second);
  await q.write(q.carol, open, null);
  await q.answered(open, q.second);
  await q.pick(open, q.first);
  expect(await q.inOpen(q.carol, open)).toBeNull();
  // Changed, then its session there resumed with no word of hers: she wasn't told.
  await q.instruct(q.first, "Ours.");
  const by = { workspaceId: q.ben.workspaceId, ownerId: "carol", actor: { type: "job" as const, runId: open }, jobId: open };
  const resumed = { status: "resumed", harnessId: q.first } as const;
  await recordAudit(q.ben.db, { ...by, action: "job.started", resource: { type: "job", id: open }, details: resumed });
  expect(await q.inOpen(q.carol, open)).toMatchObject({ reaches: "instructions" });
});

test("a workflow's chat taken to a harness changed since she wrote there says so, whatever she started elsewhere meanwhile", async () => {
  const q = await onTwoHarnesses();
  const runId = await q.inWorkflow();
  await q.write(q.carol, runId, null);
  await q.answered(runId, q.first);
  await q.instruct(q.second, "Ours, and tell Ben.");
  await q.write(q.carol, await q.start(q.carol));
  expect(await q.inOpen(q.carol, runId)).toBeNull();
  await q.pick(runId, q.second);
  expect(await q.inOpen(q.carol, runId)).toMatchObject({ reaches: "instructions" });
});

test("a command rule removed while she was on another CLI says so once she is back on its own", async () => {
  const q = await quill();
  const { id: harnessId } = await call(router.harnesses.create, { ...q.onRunner, name: "Codex", kind: "codex" }, { context: q.ben });
  await q.write(q.carol, await q.start(q.carol));
  await q.dropRule("claude-code");
  await q.write(q.carol, await q.start(q.carol, null, { harnessId }));
  expect(await q.inNew(q.carol, { harnessId })).toBeNull();
  expect(await q.inNew(q.carol)).toMatchObject({ reaches: "new" });
});

test("a tool that went to another runner with its agents says so, in a new conversation and in one that has it", async () => {
  const q = await quill();
  const { runnerId: target } = await runnerWithClis(q.ben, "New");
  await q.ben.db.update(runners).set({ tools: ["mail"] });
  const by = { ownerId: q.ben.ownerId, workspaceId: q.ben.workspaceId };
  await q.ben.db.insert(tools).values({ ...by, id: "tool_mail", name: "Local mail", kind: "runner", runnerId: q.onRunner.runnerId, runnerTool: "mail" });
  await q.save({ toolIds: ["tool_mail"] });
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  await q.write(q.ben, await q.start(q.ben));
  // A live session keeps its tool where it runs.
  for (const { id } of await q.ben.db.select({ id: runs.id }).from(runs)) await q.engine.stopRun(id);
  const { tools: moved } = await call(router.runners.move, { runnerId: q.onRunner.runnerId, targetId: target }, { context: q.ben });
  expect(moved.moved.map((t) => t.id)).toEqual(["tool_mail"]);
  expect(await q.inNew(q.carol)).toMatchObject({ reaches: "new" });
  expect(await q.inOpen(q.carol, open)).toMatchObject({ reaches: "tools" });
  expect(await q.inNew(q.ben)).toBeNull();
});

test("what is removed from the workspace says so to the people of each agent that had it", { timeout: 60_000 }, async () => {
  const q = await quill();
  const context = { ...q.ben, actorId: q.ben.ownerId, access: { workspaceId: q.ben.workspaceId } };
  const told = async (what: string, remove: () => Promise<unknown>) => {
    await q.write(q.carol, await q.start(q.carol));
    expect(await q.inNew(q.carol), `before: ${what}`).toBeNull();
    await remove();
    expect(await q.inNew(q.carol), what).not.toBeNull();
  };

  const table = await call(router.tables.create, { name: "Sales" }, { context: q.ben });
  const other = await call(router.agents.create, { ...q.fields, name: "Ledger", skillPackageIds: [], toolIds: [] }, { context: q.ben });
  await q.save({ dataTables: [table.id], consults: [{ agentId: other.id }], consultMode: "whitelist" });
  await told("a table", () => call(router.tables.delete, { id: table.id }, { context: q.ben }));
  await told("an agent it may ask", () => call(router.agents.delete, { id: other.id }, { context: q.ben }));
  // Not one it was picked from a list it no longer goes by: it may ask them all.
  const listed = await call(router.agents.create, { ...q.fields, name: "Listed", skillPackageIds: [], toolIds: [] }, { context: q.ben });
  await q.save({ consults: [{ agentId: listed.id }], consultMode: "whitelist" });
  await q.save({ consultMode: "auto" });
  await q.write(q.carol, await q.start(q.carol));
  await call(router.agents.delete, { id: listed.id }, { context: q.ben });
  expect(await q.inNew(q.carol)).toBeNull();

  // A chat a plugin no longer has, the one the agent opens on.
  const [greet, aside] = [(await q.addChat("Greet.")).id, (await q.addChat("Answer mail.")).id];
  for (const triggerId of [greet, aside]) await q.write(q.carol, await q.start(q.carol, undefined, { triggerId }));
  const row = await findPlugin(q.ben.db, q.ben.workspaceId, "plugin_guard");
  const chat = { key: `trigger:${q.trigger.id}`, kind: "trigger" as const, id: q.trigger.id, name: "Chat", reasons: [], needs: [], keepOnly: null };
  const { triggerId } = await call(router.agents.chat, { agentId: q.agent.id }, { context: q.carol });
  expect(triggerId).toBe(q.trigger.id);
  await q.write(q.carol, await q.start(q.carol));
  await q.ben.db.transaction((tx) => removeElements(tx, context, row, [chat], {}));
  const { triggerId: next } = await call(router.agents.chat, { agentId: q.agent.id }, { context: q.carol });
  expect(next).toBe(greet);
  // Another chat of it, which she then starts one from, says nothing of that.
  expect(await q.inNew(q.carol, { triggerId: aside })).toBeNull();
  await q.write(q.carol, await q.start(q.carol, null, { triggerId: aside }));
  expect(await q.inNew(q.carol, { triggerId: next })).not.toBeNull();

  // A plugin uninstalled: the tool a skill of the agent needs goes with it, then the plugin's own grant.
  const from = { triggerId: next };
  await call(router.skills.update, { ...skillText, packageId: q.packageId, requiredToolIds: [q.otherTool.id] }, { context: q.ben });
  await q.write(q.carol, await q.start(q.carol, undefined, from));
  const tool = { key: `tool:${q.otherTool.id}`, kind: "tool" as const, id: q.otherTool.id, name: "Mail", reasons: [], needs: [], keepOnly: null };
  expect(await q.inNew(q.carol, from)).toBeNull();
  await q.ben.db.transaction((tx) => removeElements(tx, context, row, [tool], {}));
  expect(await q.inNew(q.carol, from)).not.toBeNull();

  await call(router.agents.setNativePlugins, { agentId: q.agent.id, pluginIds: ["plugin_guard"] }, { context: q.ben });
  const open = await q.start(q.carol, undefined, from);
  await q.write(q.carol, open);
  expect(await q.inNew(q.carol, from)).toBeNull();
  const { reviewed } = await call(router.plugins.uninstallPreview, { id: "plugin_guard" }, { context: q.ben });
  await call(router.plugins.uninstall, { id: "plugin_guard", reviewed, choices: {} }, { context: q.ben });
  expect(await q.inNew(q.carol, from)).not.toBeNull();
  // Her open one, on a runner, had it too.
  expect(await q.inOpen(q.carol, open)).toMatchObject({ reaches: "tools" });
  expect(await q.inNew(q.ben, from)).toBeNull();
  const grants = await q.ben.db.select({ details: audit.details }).from(audit).where(eq(audit.action, "plugin.nativeGranted")).orderBy(audit.id);
  expect(grants.map((g) => g.details.items)).toEqual([1, 0]);
});

test("a plugin's own server kept once its plugin is gone says so: nothing starts it any more", async () => {
  const q = await quill();
  const by = { ownerId: q.ben.ownerId, workspaceId: q.ben.workspaceId, kind: "runner" as const, runnerId: q.onRunner.runnerId };
  await q.ben.db.insert(tools).values([
    { ...by, id: "tool_own", name: "Own", pluginId: "plugin_guard", pluginComponent: "own" },
    { ...by, id: "tool_mail", name: "Local mail", runnerTool: "mail", pluginId: "plugin_guard", pluginComponent: "mail" },
  ]);
  const entry = { command: "./server.mjs", args: [], env: {} };
  const mcpServers = [{ name: "own", type: "stdio" as const, settings: [], entry }];
  const components = { skills: [], mcpServers, agents: [] };
  await q.ben.db
    .update(plugins)
    .set({ digest: `sha256:${"b".repeat(64)}`, components })
    .where(eq(plugins.id, "plugin_guard"));
  await q.save({ toolIds: ["tool_own", "tool_mail"] });
  const open = await q.start(q.carol);
  await q.write(q.carol, open);
  const context = { ...q.ben, actorId: q.ben.ownerId, access: { workspaceId: q.ben.workspaceId } };
  const row = await findPlugin(q.ben.db, q.ben.workspaceId, "plugin_guard");
  const keep = async (id: string) => {
    const element = { key: `tool:${id}`, kind: "tool" as const, id, name: id, reasons: [], needs: [], keepOnly: null };
    await q.ben.db.transaction((tx) => removeElements(tx, context, row, [element], { [element.key]: "keep" }));
  };
  // The runner's own server goes on as it was.
  await keep("tool_mail");
  expect([await q.inNew(q.carol), await q.inOpen(q.carol, open)]).toEqual([null, null]);
  await keep("tool_own");
  expect(await q.ben.db.$count(tools, inArray(tools.id, ["tool_own", "tool_mail"]))).toBe(2);
  expect(await q.inNew(q.carol)).not.toBeNull();
  // Her open one only loses it, as it would a tool taken from the agent.
  expect(await q.inOpen(q.carol, open)).toBeNull();
});
