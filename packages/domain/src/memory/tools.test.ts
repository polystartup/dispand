import { call } from "@orpc/server";
import { expect, onTestFinished, test } from "vitest";
import { callPlatformTool, toolsOf, type JobIdentity } from "../platform/call.ts";
import type { Bundle, TableScope } from "../platform/bundles.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, ownerContext } from "../runners/test-support.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { MAX_MEMORY_ENTRIES, memoryPlace, type MemoryScope, type MemoryTarget, PATH_RULE } from "./model.ts";
import { listMemory, memoryRevisionsOf } from "./store.ts";
import { refuseProposedWrite } from "./tools.ts";

const entry = (path: string, body = "Body") => ({ path, name: `Name of ${path}`, description: `About ${path}`, type: "fact", body });
const notFound = { ok: false, error: "Not found" };

/** An agent with `bundles` on table t1 (of t1 and t2) learning into `selfLearning`, and a Job of it still going. */
async function setup(
  bundles: Bundle[] = ["data"],
  selfLearning: MemoryTarget[] = ["agent", "data", "workspace"],
  scope: (t1: string, t2: string) => TableScope = (t1) => [t1],
) {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const t1 = await call(router.tables.create, { name: "Clients" }, { context });
  const t2 = await call(router.tables.create, { name: "Matters" }, { context });
  const base = { name: "Clerk", harnessId: harness.id, systemPrompt: "" };
  const agent = await call(router.agents.create, { ...base, bundles, dataTables: scope(t1.id, t2.id), selfLearning }, { context });
  const other = await call(router.agents.create, { ...base, name: "Other" }, { context });
  const start = async (agentId: string) => {
    const trigger = await call(
      router.triggers.create,
      { agentId, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
      { context },
    );
    const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context });
    const job: JobIdentity = { runId, ownerId: context.ownerId, workspaceId: context.workspaceId, agentId };
    return { job, tool: (name: string, input: unknown = {}) => callPlatformTool(context, job, name, input) };
  };
  const { job, tool } = await start(agent.id);
  const setAgent = (patch: { bundles?: Bundle[]; dataTables?: TableScope; selfLearning?: MemoryTarget[] }) =>
    call(router.agents.update, { ...base, id: agent.id, bundles, dataTables: scope(t1.id, t2.id), selfLearning, ...patch }, { context });
  return { context, agent, other, job, t1, t2, tool, start, setAgent };
}

test("a Job writes each scope its targets name, and the write records its agent, run and configure", async () => {
  const { context, agent, job, t1, tool } = await setup();
  expect(await tool("memory_add", { scope: "workspace", ...entry("billing.md", "Monthly") })).toEqual({ ok: true, output: { path: "billing.md" } });
  expect(await tool("memory_add", { scope: "agent", ...entry("habits.md") })).toMatchObject({ ok: true });
  expect(await tool("memory_add", { scope: "table", tableId: t1.id, ...entry("acme.md") })).toMatchObject({ ok: true });
  const author = { type: "agent", agentId: agent.id, runId: job.runId, configure: false };
  for (const where of [{ scope: "workspace" as const }, { scope: "agent" as const, agentId: agent.id }, { scope: "table" as const, tableId: t1.id }]) {
    expect((await listMemory(context.db, context.workspaceId, where)).map((e) => e.author)).toEqual([author]);
  }
  expect(await tool("memory_update", { scope: "workspace", ...entry("billing.md", "Quarterly") })).toMatchObject({ ok: true });
  expect(await tool("memory_read", { scope: "workspace", path: "billing.md" })).toMatchObject({
    ok: true,
    output: { body: "Quarterly", author: { type: "agent", agentId: agent.id, jobId: job.runId, configure: false }, accepted: false },
  });
  expect(await tool("memory_remove", { scope: "agent", path: "habits.md" })).toEqual({ ok: true, output: { path: "habits.md", removed: true } });
  expect(await tool("memory_remove", { scope: "agent", path: "habits.md" })).toEqual({ ok: false, error: "There is no entry habits.md." });
  expect(await listMemory(context.db, context.workspaceId, { scope: "agent", agentId: agent.id })).toEqual([]);

  // A Job that configures the workspace writes with `configure`.
  const configurer = await setup(["data", "configure"], ["workspace"]);
  await configurer.tool("memory_add", { scope: "workspace", ...entry("a.md") });
  expect((await listMemory(configurer.context.db, configurer.context.workspaceId, { scope: "workspace" }))[0]!.author).toMatchObject({ configure: true });
});

test("each memory tool writes exactly the place its card names (memoryPlace), and a scope its ids contradict is refused before any card", async () => {
  const { context, agent, job, t1, tool } = await setup();
  const places: Record<string, MemoryScope> = {
    workspace: { scope: "workspace" },
    agent: { scope: "agent", agentId: agent.id },
    table: { scope: "table", tableId: t1.id },
  };
  const paths = async (): Promise<Record<string, string[]>> =>
    Object.fromEntries(
      await Promise.all(Object.entries(places).map(async ([k, where]) => [k, (await listMemory(context.db, context.workspaceId, where)).map((e) => e.path)])),
    );
  for (const scope of ["workspace", "agent", "table"] as const) {
    const input = { scope, ...(scope === "table" ? { tableId: t1.id } : {}) };
    const card = memoryPlace(input);
    expect(card).toEqual(scope === "table" ? { scope, tableId: t1.id } : { scope });
    if ("error" in card) throw new Error(card.error);
    const path = `${scope}.md`;
    await tool("memory_add", { ...input, ...entry(path) });
    await tool("memory_update", { ...input, ...entry(path, "Changed") });
    // Only the place the card names holds it, rewritten.
    for (const [k, list] of Object.entries(await paths())) expect(list.includes(path), `${scope} in ${k}`).toBe(k === card.scope);
    expect((await listMemory(context.db, context.workspaceId, places[scope]!)).find((e) => e.path === path)!.body).toBe("Changed");
    expect(await tool("memory_remove", { ...input, path })).toMatchObject({ ok: true });
    expect((await paths())[scope]).not.toContain(path);
  }
  const before = await paths();
  for (const name of ["memory_add", "memory_update", "memory_remove"]) {
    for (const input of [{ scope: "workspace", tableId: t1.id }, { scope: "agent", tableId: t1.id }, { scope: "person", tableId: t1.id }, { scope: "table" }]) {
      const why = memoryPlace(input);
      expect(why).toHaveProperty("error");
      const call = { ...input, ...entry("rules.md") };
      // Refused by name when proposed (no card is made), and when called.
      expect(await refuseProposedWrite(context, job, call as never)).toBe((why as { error: string }).error);
      expect(await tool(name, name === "memory_remove" ? { ...input, path: "rules.md" } : call)).toMatchObject({
        ok: false,
        error: expect.stringContaining((why as { error: string }).error),
      });
    }
  }
  expect(await paths()).toEqual(before);
});

test("a write outside the Job's targets is refused with the target named", async () => {
  const { t1, tool } = await setup(["data"], ["agent"]);
  expect(await tool("memory_add", { scope: "workspace", ...entry("a.md") })).toEqual({
    ok: false,
    error: "This agent may not write the workspace's memory: its self-learning doesn't include workspace.",
  });
  expect(await tool("memory_add", { scope: "table", tableId: t1.id, ...entry("a.md") })).toEqual({
    ok: false,
    error: "This agent may not write a table's memory: its self-learning doesn't include data.",
  });
  const data = await setup(["data"], ["data"]);
  expect(await data.tool("memory_update", { scope: "agent", ...entry("a.md") })).toEqual({
    ok: false,
    error: "This agent may not write its own memory: its self-learning doesn't include agent.",
  });
  expect(await data.tool("memory_remove", { scope: "agent", path: "a.md" })).toEqual({
    ok: false,
    error: "This agent may not write its own memory: its self-learning doesn't include agent.",
  });
  // The data target without the data bundle writes no table.
  const noData = await setup(["configure"], ["data"], () => "all");
  expect(await noData.tool("memory_add", { scope: "table", tableId: noData.t1.id, ...entry("a.md") })).toEqual({
    ok: false,
    error: "This agent may not write a table's memory: it doesn't work on data.",
  });
});

test("a Job that learns nothing reads memory but has no write tool", async () => {
  const { context, job, tool } = await setup(["data"], []);
  const names = (await toolsOf(context.db, job)).map((t) => t.name);
  expect(names).toContain("memory_read");
  expect(names.filter((n) => n.startsWith("memory_"))).toEqual(["memory_read"]);
  expect(await tool("memory_add", { scope: "agent", ...entry("a.md") })).toEqual({ ok: false, error: "This agent may not use memory_add" });
  // Every Job reads, with no bundle at all.
  const bare = await setup([], []);
  expect((await toolsOf(bare.context.db, bare.job)).map((t) => t.name)).toEqual([
    "questions_list",
    "questions_get",
    "questions_answer",
    "memory_read",
    "artifact_show",
    "files_read",
    "files_save",
    "settle_call",
    "jobs_wait",
    "skills_read",
    "skills_write",
    "notes_leave",
    "report_proof",
    "check_now",
  ]);
  expect(await bare.tool("memory_read", { scope: "workspace" })).toEqual({ ok: true, output: { entries: 0, index: "" } });
});

test("a table outside the Job's tables, or no table of the owner's, answers Not found", async () => {
  const { t2, tool } = await setup();
  expect(await tool("memory_add", { scope: "table", tableId: t2.id, ...entry("a.md") })).toEqual(notFound);
  expect(await tool("memory_read", { scope: "table", tableId: t2.id })).toEqual(notFound);
  expect(await tool("memory_remove", { scope: "table", tableId: t2.id, path: "a.md" })).toEqual(notFound);
  expect(await tool("memory_add", { scope: "table", ...entry("a.md") })).toEqual({ ok: false, error: "The table scope needs a tableId." });
  const all = await setup(["data"], ["data"], () => "all");
  expect(await all.tool("memory_add", { scope: "table", tableId: "table_nobody", ...entry("a.md") })).toEqual(notFound);
  expect(await all.tool("memory_read", { scope: "table", tableId: "table_nobody" })).toEqual(notFound);
  // A table's memory is read with `data` only.
  const noData = await setup(["configure"], [], () => "all");
  expect(await noData.tool("memory_read", { scope: "table", tableId: noData.t1.id })).toEqual(notFound);
});

test("memory_read gives another agent's memory only to a Job that configures the workspace", async () => {
  const { context, other, tool } = await setup(["data"]);
  await call(router.memories.write, { where: { scope: "agent", agentId: other.id }, entry: entry("x.md") }, { context });
  expect(await tool("memory_read", { scope: "agent", agentId: other.id })).toEqual(notFound);
  const configurer = await setup(["configure"]);
  await call(
    router.memories.write,
    { where: { scope: "agent", agentId: configurer.other.id }, entry: entry("x.md", "Secret sauce") },
    { context: configurer.context },
  );
  expect(await configurer.tool("memory_read", { scope: "agent", agentId: configurer.other.id })).toEqual({
    ok: true,
    output: { entries: 1, index: "Facts:\n- [Name of x.md](x.md): About x.md" },
  });
  expect(await configurer.tool("memory_read", { scope: "agent", agentId: configurer.other.id, path: "x.md" })).toMatchObject({
    ok: true,
    output: { body: "Secret sauce", author: { type: "person" }, accepted: true },
  });
  expect(await configurer.tool("memory_read", { scope: "agent", agentId: "agent_nobody" })).toEqual(notFound);
  // Writes to the agent scope always land in the Job's own agent's memory: naming another's is refused, not dropped.
  expect(await configurer.tool("memory_add", { scope: "agent", agentId: configurer.other.id, ...entry("theirs.md") })).toEqual({
    ok: false,
    error: 'input: Unrecognized key: "agentId"',
  });
  await configurer.tool("memory_add", { scope: "agent", ...entry("mine.md") });
  expect(
    (await listMemory(configurer.context.db, configurer.context.workspaceId, { scope: "agent", agentId: configurer.agent.id })).map((e) => e.path),
  ).toEqual(["mine.md"]);
});

test("a path a CLI would load or that leaves the folder is refused as memories.write refuses it", async () => {
  const { context, tool } = await setup();
  for (const path of [
    "CLAUDE.md",
    "notes/claude.md",
    "x/AGENTS.override.md",
    ".claude/x.md",
    "../x.md",
    "/x.md",
    "a//b.md",
    "a\\b.md",
    "x.txt",
    "MEMORY.md",
    `${"a".repeat(118)}.md`,
  ]) {
    expect(await tool("memory_add", { scope: "workspace", ...entry(path), name: "Bad path" }), path).toEqual({ ok: false, error: PATH_RULE });
    await expect(
      call(router.memories.write, { where: { scope: "workspace" }, entry: { ...entry(path), name: "Bad path" } }, { context }),
      path,
    ).rejects.toMatchObject({ message: PATH_RULE });
  }
  expect(await tool("memory_add", { scope: "workspace", ...entry(`${"a".repeat(117)}.md`), name: "Longest path" })).toMatchObject({ ok: true });
});

test("the 101st entry of a memory is refused with the reason", async () => {
  const { tool } = await setup();
  for (let i = 0; i < MAX_MEMORY_ENTRIES; i++) expect(await tool("memory_add", { scope: "agent", ...entry(`e${i}.md`) })).toMatchObject({ ok: true });
  expect(await tool("memory_add", { scope: "agent", ...entry("one-more.md") })).toEqual({
    ok: false,
    error: `This memory holds ${MAX_MEMORY_ENTRIES} entries already: remove one first.`,
  });
});

test("rights taken back while the Job waits apply to its next write", async () => {
  const { t1, tool, setAgent } = await setup(["data"], ["agent", "data", "workspace"], () => "all");
  expect(await tool("memory_add", { scope: "workspace", ...entry("a.md") })).toMatchObject({ ok: true });
  await setAgent({ selfLearning: ["agent", "data"] });
  expect(await tool("memory_add", { scope: "workspace", ...entry("b.md") })).toEqual({
    ok: false,
    error: "This agent may not write the workspace's memory: its self-learning doesn't include workspace.",
  });
  expect(await tool("memory_add", { scope: "table", tableId: t1.id, ...entry("a.md") })).toMatchObject({ ok: true });
  await setAgent({ selfLearning: ["agent", "data"], dataTables: [] });
  expect(await tool("memory_add", { scope: "table", tableId: t1.id, ...entry("b.md") })).toEqual(notFound);
  await setAgent({ selfLearning: ["agent", "data"], bundles: [], dataTables: "all" });
  expect(await tool("memory_add", { scope: "table", tableId: t1.id, ...entry("b.md") })).toEqual({
    ok: false,
    error: "This agent may not write a table's memory: it doesn't work on data.",
  });
  await setAgent({ selfLearning: [], bundles: [] });
  expect(await tool("memory_add", { scope: "agent", ...entry("b.md") })).toEqual({ ok: false, error: "This agent may not use memory_add" });
  // Added back, a target never reaches the Job beyond its snapshot.
  await setAgent({ selfLearning: ["agent", "data", "workspace"], bundles: ["data"] });
  expect(await tool("memory_add", { scope: "workspace", ...entry("c.md") })).toMatchObject({ ok: true });
});

test("a target added after the Job was created is not the Job's", async () => {
  const { tool, setAgent } = await setup(["data"], ["agent"]);
  await setAgent({ selfLearning: ["agent", "workspace"] });
  expect(await tool("memory_add", { scope: "workspace", ...entry("a.md") })).toMatchObject({ ok: false });
});

test("two Jobs writing one path at once: one add lands, both updates are kept", async () => {
  const { context, agent, tool, start } = await setup(["data"], ["workspace"]);
  const second = await start(agent.id);
  const added = await Promise.all([
    tool("memory_add", { scope: "workspace", ...entry("a.md", "One") }),
    second.tool("memory_add", { scope: "workspace", ...entry("a.md", "Two") }),
  ]);
  expect(added.filter((r) => r.ok)).toHaveLength(1);
  expect(added.find((r) => !r.ok)).toEqual({ ok: false, error: "An entry a.md exists already." });
  await Promise.all([
    tool("memory_update", { scope: "workspace", ...entry("a.md", "Three") }),
    second.tool("memory_update", { scope: "workspace", ...entry("a.md", "Four") }),
  ]);
  const [row] = await listMemory(context.db, context.workspaceId, { scope: "workspace" });
  const revisions = await memoryRevisionsOf(context.db, row!.id);
  expect(revisions.map((r) => r.revision)).toEqual([3, 2, 1]);
  expect(row!.body).toBe(revisions[0]!.body);
  expect(await tool("memory_update", { scope: "workspace", ...entry("b.md") })).toEqual({ ok: false, error: "There is no entry b.md." });
});

test("memory writes and reads are traced and counted by result, with no path, name or body", async () => {
  const { tool } = await setup(["data"], ["agent"]);
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const secret = { path: "sentinel-path.md", name: "sentinel-name", description: "sentinel-description", type: "fact", body: "sentinel-body" };
  await tool("memory_add", { scope: "agent", ...secret });
  await tool("memory_add", { scope: "workspace", ...secret });
  await tool("memory_read", { scope: "agent", path: "sentinel-path.md" });
  await tool("memory_read", { scope: "agent", path: "sentinel-missing.md" });
  const points = await t.metrics();
  expect(points).toContainEqual({
    name: "dispand.memory.writes",
    attributes: { "dispand.memory.scope": "agent", "dispand.memory.op": "add", "dispand.result": "ok" },
  });
  expect(points).toContainEqual({
    name: "dispand.memory.writes",
    attributes: { "dispand.memory.scope": "workspace", "dispand.memory.op": "add", "dispand.result": "refused" },
  });
  expect(points).toContainEqual({ name: "dispand.memory.reads", attributes: { "dispand.memory.scope": "agent", "dispand.result": "ok" } });
  expect(points).toContainEqual({ name: "dispand.memory.reads", attributes: { "dispand.memory.scope": "agent", "dispand.result": "refused" } });
  expect(t.spans().find((s) => s.name === "memory.read")!.attributes).toMatchObject({ "dispand.memory.scope": "agent", "dispand.result": "ok" });
  expect(await t.all()).not.toContain("sentinel");
});
