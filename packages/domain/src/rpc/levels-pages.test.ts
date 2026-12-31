import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { runnerWithClis, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";
import { buildPage } from "../pages/build.ts";
import { callPlatformTool } from "../platform/call.ts";
import { router } from "./router.ts";

test("levels › each member has their own pages, and puts on them what the workspace has, whoever made it", async () => {
  const owner = await ownerContext();
  const table = await call(router.tables.create, { name: "Clients" }, { context: owner });
  const workflow = await call(router.workflows.create, { name: "Onboard" }, { context: owner });
  const mine = await call(router.pages.create, { title: "Mine" }, { context: owner });
  const pat = await personContext(owner, "pat", "member");
  const page = await call(router.pages.create, { title: "Mine" }, { context: pat });
  expect((await call(router.pages.list, undefined, { context: pat })).map((p) => p.id)).not.toContain(mine.id);
  await expect(call(router.pages.get, { id: mine.id }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(call(router.pages.setPinned, { id: mine.id, pinned: false }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await call(router.pages.list, undefined, { context: owner })).find((p) => p.id === mine.id)!.pinnedAt).not.toBeNull();
  await call(router.widgets.create, { pageId: page.id, type: "workflow-form", workflowId: workflow.id }, { context: pat });
  const [name] = (await call(router.tables.get, { id: table.id }, { context: pat })).fields;
  await call(router.widgets.create, { pageId: page.id, type: "table", tableId: table.id, config: { fieldIds: [name!.id] } }, { context: pat });
  expect((await call(router.pages.get, { id: page.id }, { context: pat })).widgets).toHaveLength(2);
});

test("levels › a page an agent built is the workspace's: every member opens, renames and deletes it, and pins it for themselves", async () => {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const pat = await personContext(owner, "pat", "member");
  const { id } = await owner.db.transaction((tx) =>
    buildPage(tx, { workspaceId: owner.workspaceId, title: "Refunds", code: "<p>Refunds</p>", powers: {}, agentId: agent.id, approvedBy: owner.ownerId }),
  );
  const listed = async (context: typeof owner) => (await call(router.pages.list, undefined, { context })).find((p) => p.id === id);
  // Pinned for who approved it, and nobody else.
  expect(await listed(owner)).toEqual({
    id,
    title: "Refunds",
    access: "workspace",
    built: true,
    builtBy: "Builder",
    builtById: agent.id,
    edits: true,
    pinnedAt: expect.any(Date),
  });
  expect(await listed(pat)).toMatchObject({ pinnedAt: null });
  await call(router.pages.setPinned, { id, pinned: true }, { context: pat });
  expect((await listed(pat))!.pinnedAt).not.toBeNull();
  expect((await call(router.search.resources, { query: "refu" }, { context: pat })).pages).toEqual([{ id, name: "Refunds" }]);
  await call(router.pages.rename, { id, title: "Refund desk" }, { context: pat });
  // It outlives the agent that built it.
  await call(router.agents.delete, { id: agent.id }, { context: owner });
  expect(await call(router.pages.get, { id }, { context: pat })).toEqual({
    id,
    ownerId: null,
    title: "Refund desk",
    edits: true,
    built: { version: 1, code: "<p>Refunds</p>", tableGone: false },
    widgets: [],
  });
  // It holds no widget, and another workspace never sees it.
  const table = await call(router.tables.create, { name: "Clients" }, { context: owner });
  const [name] = (await call(router.tables.get, { id: table.id }, { context: owner })).fields;
  const widget = { pageId: id, type: "table" as const, tableId: table.id, config: { fieldIds: [name!.id] } };
  await expect(call(router.widgets.create, widget, { context: owner })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const { a: here, b: elsewhere } = await secondWorkspace(owner);
  await expect(call(router.pages.get, { id }, { context: elsewhere })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await call(router.pages.delete, { id }, { context: pat });
  expect(await listed(here)).toBeUndefined();
});

test("levels › a member writes the workspace's memory and another member reads it", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  await call(
    router.memories.write,
    { where: { scope: "workspace" }, entry: { path: "clients.md", name: "Clients", description: "How clients pay", type: "fact", body: "Ada pays on time." } },
    { context: pat },
  );
  const listed = await call(router.memories.list, { scope: "workspace" }, { context: owner });
  expect(JSON.stringify(listed)).toContain("Ada pays on time.");
});

test("levels › a member reads and writes Stem's own memory as any agent's, and nothing of another person's private memory with it", async () => {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const { agentId } = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context: owner });
  const shared = { scope: "agent" as const, agentId };
  const entry = { path: "me.md", name: "Me", description: "About me", type: "fact" as const, body: "Private." };
  await call(router.memories.write, { where: shared, entry: { ...entry, body: "Everyone's." } }, { context: owner });
  const { id } = await call(router.memories.write, { where: { scope: "person", agentId }, entry }, { context: owner });
  const pat = await personContext(owner, "pat", "member");
  expect((await call(router.memories.list, shared, { context: pat })).entries.map((m) => m.body)).toEqual(["Everyone's."]);
  await call(router.memories.write, { where: shared, entry: { ...entry, body: "Changed." }, revision: 1 }, { context: pat });
  expect(await call(router.memories.list, { scope: "person", agentId }, { context: pat })).toEqual({ index: "", entries: [], removed: [] });
  await expect(call(router.memories.remove, { id }, { context: pat })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("levels › a configuring Job can't read another person's private memory with Stem either", async () => {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const pat = await personContext(owner, "pat", "member");
  const assistant = await call(router.agents.ensureAssistant, { harnessId: harness.id }, { context: pat });
  const entry = { path: "me.md", name: "Me", description: "About me", type: "fact" as const, body: "Private." };
  await call(router.memories.write, { where: { scope: "person", agentId: assistant.agentId }, entry }, { context: pat });
  await call(router.memories.write, { where: { scope: "workspace" }, entry: { ...entry, path: "shared.md", body: "Shared." } }, { context: pat });
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "", bundles: ["configure"] }, { context: owner });
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context: owner },
  );
  const { runId } = await call(router.jobs.start, { triggerId: trigger.id }, { context: owner });
  const job = { runId, ownerId: owner.ownerId, workspaceId: owner.workspaceId, agentId: agent.id };
  // What the Job may read, it reads; another person's private entry, as if it weren't there.
  expect(await callPlatformTool(owner, job, "memory_read", { scope: "workspace", path: "shared.md" })).toMatchObject({ ok: true });
  const read = (scope: string) => callPlatformTool(owner, job, "memory_read", { scope, agentId: assistant.agentId, path: "me.md" });
  expect(await read("person")).toEqual({ ok: false, error: "Not found" });
  expect(await read("agent")).toEqual({ ok: false, error: "There is no entry me.md." });
});
