import { call, type InferRouterInputs } from "@orpc/server";
import { eq, getTableColumns } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test } from "vitest";
import { agents, audit, plugins, runs, user, workspaceMembers } from "../db/schema.ts";
import { STOPPED } from "../engine/errors.ts";
import { callPlatformTool } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { firedBySchedule, harnessIn, jobIdentity, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { startFakeMcp } from "../tools/test-server.ts";
import { AgentFields } from "./procedures.ts";

afterEach(() => stopTelemetry());

type Owner = Awaited<ReturnType<typeof ownerContext>> & { now?: () => Date };
type Run = Partial<typeof runs.$inferInsert>;
const PARIS = "Europe/Paris";
/** Wednesday 11 March 2026. */
const NOW = new Date("2026-03-11T12:00:00Z");

/** The owner's workspace at `NOW`, with an agent, its button and another agent. */
async function setup() {
  const base = await ownerContext();
  const owner = { ...base, now: () => NOW };
  const { harnessId } = await harnessIn(owner.db, owner.workspaceId, owner.ownerId);
  const create = (name: string, bundles: "configure"[] = []) =>
    call(router.agents.create, { name, harnessId, systemPrompt: "Be brief.", bundles }, { context: owner });
  const clerk = await create("Clerk", ["configure"]);
  const other = await create("Other");
  const button = (agentId: string) =>
    call(router.triggers.create, { agentId, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } }, { context: owner });
  const trigger = await button(clerk.id);
  const elsewhere = await button(other.id);
  await owner.db.delete(audit);
  return { owner, harnessId, clerk, other, trigger, elsewhere };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** A finished Job of Clerk's at `at`, on `model`, `name` and `revision` of it. */
const job = (
  { owner, clerk, harnessId }: Setup,
  id: string,
  at: string,
  { model, name = "Clerk", revision = 0 }: { model?: string; name?: string; revision?: number } = {},
  over: Run = {},
) =>
  owner.db.insert(runs).values({
    id,
    workspaceId: owner.workspaceId,
    ownerId: owner.ownerId,
    source: "agent",
    agentId: clerk.id,
    version: 0,
    status: "succeeded",
    createdAt: new Date(at),
    snapshot: { id: clerk.id, name, harnessId, systemPrompt: "", ...(model ? { model } : {}), skills: [], tools: [], revision },
    ...over,
  });

/** An `agent.updated` row of Clerk's at `at`. */
const updated = ({ owner, clerk }: Setup, at: string, details: (typeof audit.$inferInsert)["details"], over: Partial<typeof audit.$inferInsert> = {}) =>
  owner.db.insert(audit).values({
    id: `aud_${at}`,
    workspaceId: owner.workspaceId,
    ownerId: owner.ownerId,
    at: new Date(at),
    actor: { type: "user", userId: owner.ownerId },
    action: "agent.updated",
    resourceType: "agent",
    resourceId: clerk.id,
    result: "ok",
    details,
    ...over,
  });

const record = (s: Setup, over: { weeks?: number; timeZone?: string; triggerId?: string; agentId?: string } = {}, context: Owner = s.owner) =>
  call(router.agents.record, { agentId: s.clerk.id, timeZone: PARIS, ...over }, { context });
const zero = { jobs: 0, finished: 0, failed: 0, stopped: 0, approvalsAsked: 0, approvalsRefused: 0, questionsLapsed: 0, medianMs: null, costCents: 0 };

test("agents.record gives each week, newest first, from the one going now, with zeros for a week with no Job", async () => {
  const s = await setup();
  await job(s, "run_now", "2026-03-10T09:00:00Z", {}, { finishedAt: new Date("2026-03-10T09:01:00Z") });
  await job(s, "run_stopped", "2026-02-24T09:00:00Z", {}, { status: "failed", error: STOPPED });
  // Before the first week asked for.
  await job(s, "run_old", "2026-02-22T22:59:00Z");
  expect((await record(s, { weeks: 3 })).weeks).toEqual([
    { ...zero, start: new Date("2026-03-08T23:00:00Z"), end: new Date("2026-03-15T23:00:00Z"), jobs: 1, finished: 1, medianMs: 60_000 },
    { ...zero, start: new Date("2026-03-01T23:00:00Z"), end: new Date("2026-03-08T23:00:00Z") },
    { ...zero, start: new Date("2026-02-22T23:00:00Z"), end: new Date("2026-03-01T23:00:00Z"), jobs: 1, stopped: 1 },
  ]);
  expect((await record(s)).weeks).toHaveLength(12);
});

test("agents.record of a trigger counts its Jobs alone, and refuses another agent's", async () => {
  const s = await setup();
  await job(s, "run_hers", "2026-03-10T09:00:00Z", {}, { triggerId: s.trigger.id });
  await job(s, "run_none", "2026-03-10T09:00:00Z");
  expect((await record(s, { weeks: 1 })).weeks[0]!.jobs).toBe(2);
  expect((await record(s, { weeks: 1, triggerId: s.trigger.id })).weeks[0]!.jobs).toBe(1);
  await expect(record(s, { triggerId: s.elsewhere.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("runs.list with jobsOnly lists the Jobs the record counts: no chat and no consult", async () => {
  const s = await setup();
  const at = "2026-03-10T09:00:00Z";
  await job(s, "run_job", at);
  await job(s, "chat_1", at, {}, { conversationId: "chat_1" });
  await job(s, "run_consult", at, {}, { cause: { kind: "consult", questionId: "q", jobId: "run_job", depth: 1 } });
  const [week] = (await record(s, { weeks: 1 })).weeks;
  expect([week!.jobs, week!.finished]).toEqual([1, 1]);
  const listed = async (over: { jobsOnly?: true; status?: "finished" }) =>
    (await call(router.runs.list, { agentId: s.clerk.id, from: week!.start, to: week!.end, ...over }, { context: s.owner })).map((r) => r.id).sort();
  expect(await listed({ jobsOnly: true })).toEqual(["run_job"]);
  expect(await listed({ jobsOnly: true, status: "finished" })).toEqual(["run_job"]);
  expect(await listed({})).toEqual(["chat_1", "run_consult", "run_job"]);
});

test("agents.record finds no agent of another workspace, and takes a zone's name and 1 to 26 weeks", async () => {
  const s = await setup();
  const { a, b } = await secondWorkspace(s.owner);
  await expect(record(s, {}, b)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(record(s, { agentId: "agent_gone" }, a)).rejects.toMatchObject({ code: "NOT_FOUND" });
  for (const over of [{ timeZone: "Mars/Olympus" }, { timeZone: "+01:00" }, { weeks: 0 }, { weeks: 27 }])
    await expect(record(s, over, a), JSON.stringify(over)).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("a mark names the model before and after, at the first Job on the new one; none while nothing changed", async () => {
  const s = await setup();
  await job(s, "run_1", "2026-03-09T09:00:00Z", { model: "small" });
  await job(s, "run_2", "2026-03-09T10:00:00Z", { model: "small" });
  expect((await record(s)).marks).toEqual([]);
  await job(s, "run_3", "2026-03-10T09:00:00Z", { model: "large", revision: 1 });
  // Back to the harness's default.
  await job(s, "run_4", "2026-03-10T10:00:00Z", { revision: 2 });
  await job(s, "run_5", "2026-03-10T11:00:00Z", { revision: 2 });
  expect((await record(s)).marks).toEqual([
    { at: new Date("2026-03-10T10:00:00Z"), kinds: ["model"], model: { from: "large", to: null } },
    { at: new Date("2026-03-10T09:00:00Z"), kinds: ["model"], model: { from: "small", to: "large" } },
  ]);
});

test("a mark says what the Audit's rows between the two Jobs say, to who may read the Audit, and other to a member", async () => {
  const s = await setup();
  await job(s, "run_1", "2026-03-09T09:00:00Z");
  await updated(s, "2026-03-09T10:00:00Z", { instructions: "changed" });
  await job(s, "run_2", "2026-03-09T11:00:00Z", { revision: 1 });
  await updated(s, "2026-03-09T12:00:00Z", { permissions: "changed", toolId: "tool_1" });
  await updated(s, "2026-03-09T12:30:00Z", { access: "changed" });
  await job(s, "run_3", "2026-03-09T13:00:00Z", { revision: 3 });
  // Saved with no kind (its name), then a save whose rows are gone.
  await updated(s, "2026-03-09T14:00:00Z", {});
  await job(s, "run_4", "2026-03-09T15:00:00Z", { name: "Scribe", revision: 4 });
  await job(s, "run_5", "2026-03-09T16:00:00Z", { name: "Copyist", revision: 5 });
  // Another agent's row says nothing of this one.
  await updated(s, "2026-03-09T15:30:00Z", { instructions: "changed" }, { resourceId: s.other.id });
  const kinds = async (context: Owner) => (await record(s, {}, context)).marks.map((m) => m.kinds);
  const max = { ...s.owner, ...(await personContext(s.owner, "user_max", "manager")) };
  const bob = { ...s.owner, ...(await personContext(s.owner, "user_bob", "member")) };
  for (const manager of [s.owner, max]) expect(await kinds(manager)).toEqual([["other"], ["other"], ["other", "tools"], ["instructions"]]);
  expect(await kinds(bob)).toEqual([["other"], ["other"], ["other"], ["other"]]);
});

/** Clerk, its real Jobs and its record now (they start by the database's clock), read by its owner and by a member. */
async function live() {
  const s = await setup();
  const context = s.owner;
  const now = { ...context, now: () => new Date() };
  const bob = { ...now, ...(await personContext(now, "user_bob", "member")) };
  const start = () => call(router.jobs.start, { triggerId: s.trigger.id }, { context });
  const save = (over: Partial<InferRouterInputs<typeof router>["agents"]["update"]> = {}) =>
    call(router.agents.update, { id: s.clerk.id, name: "Clerk", harnessId: s.harnessId, systemPrompt: "Be brief.", ...over }, { context });
  const marks = async (reader: Owner = now) => (await record(s, {}, reader)).marks;
  return { ...s, bob, start, save, marks };
}

test("a real save between two real Jobs marks the second", async () => {
  const s = await live();
  await s.start();
  await s.save({ systemPrompt: "Be thorough." });
  await s.start();
  expect(await s.marks()).toEqual([{ at: expect.any(Date), kinds: ["instructions"] }]);
});

test("a save of the values it had marks nothing, of settings or of native plugins", async () => {
  const s = await live();
  await s.start();
  await s.save();
  await call(router.agents.setNativePlugins, { agentId: s.clerk.id, pluginIds: [] }, { context: s.owner });
  await s.start();
  expect(await s.marks()).toEqual([]);
});

test("one save of the model and the instructions marks both, the model with its names", async () => {
  const s = await live();
  await s.save({ model: "small" });
  await s.start();
  await s.save({ model: "large", systemPrompt: "Be thorough." });
  await s.start();
  const model = { from: "small", to: "large" };
  expect(await s.marks()).toEqual([{ at: expect.any(Date), kinds: ["model", "instructions"], model }]);
  expect(await s.marks(s.bob)).toEqual([{ at: expect.any(Date), kinds: ["model"], model }]);
});

test("a switch to another harness marks the model, with the harness's own when the agent sets none; the same harness and model, nothing", async () => {
  const s = await live();
  const cloud = (name: string, model: string) =>
    call(
      router.harnesses.create,
      { type: "cloud", name, kind: "openai-compatible", baseUrl: "https://llm.test/v1", model, systemPrompt: "" },
      { context: s.owner },
    );
  const [small, large, twin] = [await cloud("Small", "small"), await cloud("Large", "large"), await cloud("Twin", "large")];
  await s.save({ harnessId: small.id });
  await s.start();
  await s.save({ harnessId: small.id });
  await s.start();
  expect(await s.marks()).toEqual([]);
  await s.save({ harnessId: large.id });
  await s.start();
  const switched = { at: expect.any(Date), kinds: ["model"], model: { from: "small", to: "large" } };
  for (const reader of [undefined, s.bob]) expect(await s.marks(reader)).toEqual([switched]);
  await s.save({ harnessId: twin.id });
  await s.start();
  expect(await s.marks()).toEqual([{ at: expect.any(Date), kinds: ["model"], model: { from: "large", to: "large" } }, switched]);
});

test("a switch between harnesses with no model to name is a change like another", async () => {
  const s = await live();
  const second = await harnessIn(s.owner.db, s.owner.workspaceId, s.owner.ownerId, "harness_second");
  await s.start();
  await s.save({ harnessId: second.harnessId });
  await s.start();
  for (const reader of [undefined, s.bob]) expect(await s.marks(reader)).toEqual([{ at: expect.any(Date), kinds: ["other"] }]);
});

test("a harness that is gone names no model: a Job's own is still named, and another harness is a change like another", async () => {
  const s = await setup();
  const on = (id: string, at: string, harnessId: string, model?: string) =>
    job(
      s,
      id,
      at,
      {},
      { snapshot: { id: s.clerk.id, name: "Clerk", harnessId, systemPrompt: "", ...(model ? { model } : {}), skills: [], tools: [], revision: 0 } },
    );
  await on("run_1", "2026-03-09T09:00:00Z", "harness_gone");
  await on("run_2", "2026-03-09T10:00:00Z", "harness_gone_too");
  await on("run_3", "2026-03-09T11:00:00Z", "harness_gone_too", "large");
  expect((await record(s)).marks).toEqual([
    { at: new Date("2026-03-09T11:00:00Z"), kinds: ["model"], model: { from: null, to: "large" } },
    { at: new Date("2026-03-09T10:00:00Z"), kinds: ["other"] },
  ]);
});

test("a change of the Match tags rule alone is a change like another, and no second kind beside a new model", async () => {
  const s = await live();
  const modelRule = { v: 1 as const, class: [], provider: [], billing: [], harness: [s.harnessId], effort: null };
  await s.save({ model: "small" });
  await s.start();
  await s.save({ model: "small", modelRule });
  await s.start();
  const ruled = { at: expect.any(Date), kinds: ["other"] };
  for (const reader of [undefined, s.bob]) expect(await s.marks(reader)).toEqual([ruled]);
  await s.save({ model: "large", modelRule: null });
  await s.start();
  expect(await s.marks()).toEqual([{ at: expect.any(Date), kinds: ["model"], model: { from: "small", to: "large" } }, ruled]);
});

test("asking agents first, or escalation turned on while nobody has a profile, is one mark each", async () => {
  for (const change of [{ preferAgents: true }, { escalateMode: "auto" }] as const) {
    const s = await live();
    await s.start();
    await s.save(change);
    await s.start();
    for (const reader of [undefined, s.bob]) expect(await s.marks(reader), JSON.stringify(change)).toEqual([{ at: expect.any(Date), kinds: ["other"] }]);
  }
});

test("each of an agent's settings a person can change is a mark at its next Job, or says why not", { timeout: 60_000 }, async () => {
  const s = await live();
  const context = s.owner;
  const server = await startFakeMcp([{ name: "echo", inputSchema: { type: "object" }, call: () => ({ content: [] }) }]);
  onTestFinished(() => server.close());
  const tool = await call(router.tools.create, { name: "Echo", url: server.url, transport: "streamable-http", headers: {} }, { context });
  const skill = await call(router.skills.create, { name: "filing", description: "Files.", instructions: "File it.", requiredToolIds: [] }, { context });
  const second = await harnessIn(context.db, context.workspaceId, context.ownerId, "harness_second");
  const rule = { cli: "claude-code", rule: "Bash(git push)" } as const;
  await context.db.update(agents).set({ cliRules: [{ ...rule, decision: "deny" }] });
  type Fields = Parameters<typeof s.save>[0] & object;
  // A save gives every skill and tool: each change is kept in the ones after it.
  let kept: Fields = {};
  const save = (over: Fields) => () => s.save((kept = { ...kept, ...over }));
  const SELF = "which agent it is, whose and where it came from: no person's setting";
  const changes: Record<keyof typeof AgentFields.shape | keyof typeof agents.$inferSelect, string | (() => Promise<unknown>)> = {
    name: save({ name: "Scribe" }),
    description: "other agents read it, its own Jobs never do",
    systemPrompt: save({ systemPrompt: "Be thorough." }),
    extraInstructions: "only an agent made from a template has them, which this one isn't: refused on its own (agents.update)",
    harnessId: save({ harnessId: second.harnessId }),
    model: save({ model: "large" }),
    effort: save({ effort: "high" }),
    skillPackageIds: save({ skillPackageIds: [skill.packageId] }),
    toolIds: save({ toolIds: [tool.id] }),
    toolPermissions: save({ toolPermissions: [{ toolId: tool.id, unasked: ["echo"] }] }),
    bundles: save({ bundles: [] }),
    // Only an agent with `configure` has it: given back first.
    keepsOwnSettings: async () => {
      await save({ bundles: ["configure"] })();
      await call(router.agents.setConsultSteering, { agentId: s.clerk.id, keepsOwnSettings: true }, { context });
    },
    selfLearning: save({ selfLearning: ["agent"] }),
    dataTables: save({ dataTables: [] }),
    allTables: "stored for `dataTables`",
    consultMode: save({ consultMode: "whitelist" }),
    consults: save({ consults: [{ agentId: s.other.id }] }),
    escalateMode: save({ escalateMode: "whitelist" }),
    escalations: save({ escalations: [{ userId: "user_bob" }] }),
    preferAgents: save({ preferAgents: true }),
    cliRules: () => call(router.agents.removeCliRule, { id: s.clerk.id, ...rule }, { context }),
    canWait: () => call(router.agents.setCanWait, { agentId: s.clerk.id, on: false }, { context }),
    pushDefaultBranch: () => call(router.agents.setPushDefaultBranch, { agentId: s.clerk.id, on: true }, { context }),
    // Last: from then on its model is matched.
    modelRule: save({ modelRule: { v: 1, class: [], provider: [], billing: [], harness: [second.harnessId], effort: null } }),
    ...{ id: SELF, workspaceId: SELF, ownerId: SELF, builtIn: SELF, createdAt: SELF, pluginId: SELF, pluginComponent: SELF },
    revision: "counts the saves",
    access: "who may open it, not what its Jobs do",
  };
  // A new field fails until it is here.
  expect(Object.keys(changes).sort()).toEqual([...new Set([...Object.keys(AgentFields.shape), ...Object.keys(getTableColumns(agents))])].sort());
  await s.start();
  let marked = 0;
  for (const [field, change] of Object.entries(changes)) {
    if (typeof change === "string") continue;
    await change();
    await s.start();
    expect((await s.marks()).length, field).toBe(++marked);
  }
});

test("a tool set to Off between two Jobs is a mark: tools to who may read the Audit, other to a member; set to Off again, none", async () => {
  const s = await live();
  const server = await startFakeMcp([{ name: "echo", inputSchema: { type: "object" }, call: () => ({ content: [] }) }]);
  onTestFinished(() => server.close());
  const tool = await call(router.tools.create, { name: "Echo", url: server.url, transport: "streamable-http", headers: {} }, { context: s.owner });
  await s.save({ toolIds: [tool.id] });
  const off = () => call(router.agents.setToolPermission, { agentId: s.clerk.id, toolId: tool.id, action: "echo", permission: "off" }, { context: s.owner });
  await s.start();
  await off();
  await s.start();
  await off();
  await s.start();
  expect(await s.marks()).toEqual([{ at: expect.any(Date), kinds: ["tools"] }]);
  expect(await s.marks(s.bob)).toEqual([{ at: expect.any(Date), kinds: ["other"] }]);
});

test("a table the agent had, deleted between two Jobs, is a mark", async () => {
  const s = await live();
  const table = await call(router.tables.create, { name: "Notes" }, { context: s.owner });
  await s.save({ dataTables: [table.id] });
  await s.start();
  await call(router.tables.delete, { id: table.id }, { context: s.owner });
  await s.start();
  for (const reader of [undefined, s.bob]) expect(await s.marks(reader)).toEqual([{ at: expect.any(Date), kinds: ["other"] }]);
});

test("native plugins granted between two Jobs are a mark", async () => {
  const s = await live();
  await s.owner.db.insert(plugins).values({
    id: "plugin_1",
    ownerId: s.owner.ownerId,
    workspaceId: s.owner.workspaceId,
    name: "Forge",
    description: "",
    sha: "a".repeat(40),
    components: { skills: [], mcpServers: [], agents: [] },
  });
  await s.start();
  await call(router.agents.setNativePlugins, { agentId: s.clerk.id, pluginIds: ["plugin_1"] }, { context: s.owner });
  await s.start();
  for (const reader of [undefined, s.bob]) expect(await s.marks(reader)).toEqual([{ at: expect.any(Date), kinds: ["other"] }]);
});

test("what changes around the agent, another agent it may ask or a person who writes a profile, marks nothing", async () => {
  const s = await live();
  await s.save({ consultMode: "auto", escalateMode: "auto" });
  await s.start();
  await call(router.agents.create, { name: "Newcomer", harnessId: s.harnessId, systemPrompt: "", bundles: [] }, { context: s.owner });
  await s.owner.db.update(user).set({ description: "Runs the desk." }).where(eq(user.id, "user_bob"));
  await s.start();
  const jobs = await s.owner.db.select({ snapshot: runs.snapshot }).from(runs).orderBy(runs.createdAt);
  // The Jobs' own lists did change.
  expect(jobs.map((j) => [j.snapshot!.consults!.length, j.snapshot!.escalations!.length])).toEqual([
    [1, 0],
    [2, 1],
  ]);
  expect(await s.marks()).toEqual([]);
  // Taken away by a save, whom it may ask is a change.
  await s.save({ escalateMode: "disabled" });
  await s.start();
  expect(await s.marks()).toEqual([{ at: expect.any(Date), kinds: ["other"] }]);
});

test("agents_record gives a Job the record, the Audit's kinds only while the person behind it manages the workspace, and not of a run it can't read", async () => {
  const s = await setup();
  const identity = await jobIdentity(s.owner, s.clerk.id);
  // Out of the weeks read.
  await s.owner.db.update(runs).set({ createdAt: new Date("2025-01-01T00:00:00Z") });
  await job(s, "chat_other", "2026-03-09T08:00:00Z", {}, { agentId: null, conversationId: "chat_other" });
  await job(s, "run_1", "2026-03-09T09:00:00Z");
  await updated(s, "2026-03-09T10:00:00Z", { instructions: "changed" });
  await job(s, "run_2", "2026-03-09T11:00:00Z", { revision: 1 });
  // Saved from a conversation this Job can't read.
  await updated(s, "2026-03-09T12:00:00Z", { instructions: "changed" }, { jobId: "chat_other", actor: { type: "job", runId: "chat_other" } });
  await job(s, "run_3", "2026-03-09T13:00:00Z", { revision: 2 });
  const tool = async () => {
    const done = await callPlatformTool(s.owner, identity, "agents_record", { agentId: s.clerk.id, timeZone: PARIS, weeks: 1 });
    if (!done.ok) throw new Error(JSON.stringify(done));
    return done.output as Awaited<ReturnType<typeof record>>;
  };
  const read = await tool();
  expect(read.weeks[0]!.jobs).toBe(3);
  expect(read.marks.map((m) => m.kinds)).toEqual([["other"], ["instructions"]]);
  await firedBySchedule(s.owner, identity.runId);
  expect((await tool()).marks.map((m) => m.kinds)).toEqual([["other"], ["other"]]);
});

test("a manager made a member reads no kind from then on", async () => {
  const s = await setup();
  const max = { ...s.owner, ...(await personContext(s.owner, "user_max", "manager")) };
  await job(s, "run_1", "2026-03-09T09:00:00Z");
  await updated(s, "2026-03-09T10:00:00Z", { instructions: "changed" });
  await job(s, "run_2", "2026-03-09T11:00:00Z", { revision: 1 });
  expect((await record(s, {}, max)).marks[0]!.kinds).toEqual(["instructions"]);
  await s.owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "user_max"));
  expect((await record(s, {}, max)).marks[0]!.kinds).toEqual(["other"]);
});

test("a read leaves its span and its count, with the agent's id alone", async () => {
  const s = await setup();
  await s.owner.db.update(agents).set({ name: "Very private name" }).where(eq(agents.id, s.clerk.id));
  const t = await captureTelemetry();
  await record(s);
  await expect(record(s, { agentId: "agent_gone" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const spans = t.spans().filter((x) => x.name === "agent.record");
  expect(spans.map((x) => x.attributes)).toEqual([
    { "dispand.agent.id": s.clerk.id, "dispand.result": "ok" },
    { "dispand.agent.id": "agent_gone", "dispand.result": "not-found" },
  ]);
  const counted = (await t.metrics()).filter((m) => m.name === "dispand.agent.records").map((m) => m.attributes);
  expect(counted).toEqual([{ "dispand.result": "ok" }, { "dispand.result": "not-found" }]);
  expect(await t.all()).not.toContain("Very private name");
});
