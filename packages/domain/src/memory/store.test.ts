import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { audit, memories, memoryRevisions, user, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { runnerWithClis, asCli, ownerContext } from "../runners/test-support.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { MAX_MEMORY_ENTRIES, type MemoryAuthor, PATH_RULE } from "./model.ts";
import { acceptMemory, listMemory, memoryIndex, memoryRevisionsOf, removeMemory, restoreMemory, revertMemory, writeMemory } from "./store.ts";

const entry = (path: string, body = "Body", type = "fact") => ({ path, name: `Name of ${path}`, description: `About ${path}`, type, body });

async function setup() {
  const context = await ownerContext();
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const agent = await call(
    router.agents.create,
    { harnessId: harness.id, systemPrompt: "", skillPackageIds: [], toolIds: [], name: "Clerk", bundles: ["data"] },
    { context },
  );
  const table = await call(router.tables.create, { name: "Clients" }, { context });
  const agentAuthor: MemoryAuthor = { type: "agent", agentId: agent.id, runId: "run_1", configure: false };
  return { context, db: context.db, ownerId: context.ownerId, workspaceId: context.workspaceId, agent, table, agentAuthor };
}

test("owner's procedures add, update, remove and list an entry in every scope", async () => {
  const { context, agent, table } = await setup();
  for (const where of [{ scope: "workspace" as const }, { scope: "table" as const, tableId: table.id }, { scope: "agent" as const, agentId: agent.id }]) {
    const { id } = await call(router.memories.write, { where, entry: entry("clients/acme.md", "First") }, { context });
    await call(router.memories.write, { where, entry: entry("clients/acme.md", "Second"), revision: 1 }, { context });
    await call(router.memories.write, { where, entry: entry("billing.md", "Monthly", "business") }, { context });
    const listed = await call(router.memories.list, where, { context });
    expect(listed.entries.map((e) => [e.path, e.body, e.author])).toEqual([
      ["billing.md", "Monthly", { type: "user" }],
      ["clients/acme.md", "Second", { type: "user" }],
    ]);
    expect(listed.index).toBe(
      "How the business works:\n- [Name of billing.md](billing.md): About billing.md\n\nFacts:\n- [Name of clients/acme.md](clients/acme.md): About clients/acme.md",
    );
    expect((await memoryRevisionsOf(context.db, id)).map((r) => [r.revision, r.body])).toEqual([
      [2, "Second"],
      [1, "First"],
    ]);
    await call(router.memories.remove, { id }, { context });
    const after = await call(router.memories.list, where, { context });
    expect(after.entries.map((e) => e.path)).toEqual(["billing.md"]);
    expect(after.removed.map((e) => e.path)).toEqual(["clients/acme.md"]);
  }
  // Scopes are apart: each holds its own two entries.
  expect(await context.db.select().from(memories)).toHaveLength(6);
});

test("a person's edit of an entry someone rewrote since they opened it is refused, and changes nothing", async () => {
  const { context, db, ownerId, workspaceId, agentAuthor } = await setup();
  const where = { scope: "workspace" as const };
  const { id } = await call(router.memories.write, { where, entry: entry("clients/acme.md", "Old") }, { context });
  const [opened] = (await call(router.memories.list, where, { context })).entries;
  await writeMemory(db, { ownerId, workspaceId, where, entry: entry("clients/acme.md", "The agent's"), author: agentAuthor, mode: "update" });
  const edit = (revision: number) => call(router.memories.write, { where, entry: entry("clients/acme.md", "Mine"), revision }, { context });
  await expect(edit(opened!.revision)).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "memory.editChanged" } });
  const [now] = (await call(router.memories.list, where, { context })).entries;
  expect(now).toMatchObject({ id, body: "The agent's", revision: 2 });
  await edit(now!.revision);
  expect((await call(router.memories.list, where, { context })).entries).toMatchObject([{ id, body: "Mine", revision: 3 }]);
});

test("a new entry on a path already used is refused, and the entry there stays; a removed one's path is free", async () => {
  const { context } = await setup();
  const where = { scope: "workspace" as const };
  const add = (body: string) => call(router.memories.write, { where, entry: entry("clients/acme.md", body) }, { context });
  const { id } = await add("First");
  await expect(add("Second")).rejects.toMatchObject({ code: "BAD_REQUEST", data: { key: "memory.exists", values: { path: "clients/acme.md" } } });
  expect((await call(router.memories.list, where, { context })).entries).toMatchObject([{ id, body: "First", revision: 1 }]);
  await call(router.memories.remove, { id }, { context });
  await add("Third");
  expect((await call(router.memories.list, where, { context })).entries).toMatchObject([{ id, body: "Third" }]);
});

test("paths an agent or a person may try are refused with the path rule; a 101st entry with the cap", async () => {
  const { context, db, ownerId, workspaceId, agentAuthor } = await setup();
  const where = { scope: "workspace" as const };
  const tries = [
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
  ];
  for (const path of tries) {
    await expect(call(router.memories.write, { where, entry: entry(path) }, { context }), path).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: PATH_RULE,
    });
    expect(await writeMemory(db, { ownerId, workspaceId, where, entry: entry(path), author: agentAuthor, mode: "add" })).toMatchObject({ error: PATH_RULE });
  }
  expect(
    await writeMemory(db, { ownerId, workspaceId, where, entry: { ...entry("x.md"), description: "two\nlines" }, author: agentAuthor, mode: "add" }),
  ).toMatchObject({
    error: "The description is one line.",
  });
  for (let i = 0; i < MAX_MEMORY_ENTRIES; i++)
    await writeMemory(db, { ownerId, workspaceId, where, entry: entry(`e${i}.md`), author: agentAuthor, mode: "add" });
  const cap = `This memory holds ${MAX_MEMORY_ENTRIES} entries already: remove one first.`;
  await expect(call(router.memories.write, { where, entry: entry("one-more.md") }, { context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: cap,
    data: { key: "memory.full" },
  });
  expect(await writeMemory(db, { ownerId, workspaceId, where, entry: entry("one-more.md"), author: agentAuthor, mode: "add" })).toMatchObject({ error: cap });
  // Updating one that is there still works, and a removed one doesn't count.
  expect(await writeMemory(db, { ownerId, workspaceId, where, entry: entry("e0.md", "New"), author: agentAuthor, mode: "update" })).toHaveProperty("id");
  expect(await removeMemory(db, ownerId, workspaceId, where, "e0.md", agentAuthor)).toBe(true);
  expect(await writeMemory(db, { ownerId, workspaceId, where, entry: entry("one-more.md"), author: agentAuthor, mode: "add" })).toHaveProperty("id");
  // Restoring would make 101.
  const [removed] = await db.select().from(memories).where(eq(memories.path, "e0.md"));
  expect(await restoreMemory(db, ownerId, workspaceId, removed!.id)).toMatchObject({ error: cap });
});

test("add refuses a live path, update a missing one; a table's or an agent's memory goes with it; another owner's scope is not found", async () => {
  const { context, db, ownerId, workspaceId, agent, table, agentAuthor } = await setup();
  const t = { scope: "table" as const, tableId: table.id };
  const a = { scope: "agent" as const, agentId: agent.id };
  await writeMemory(db, { ownerId, workspaceId, where: t, entry: entry("x.md"), author: agentAuthor, mode: "add" });
  expect(await writeMemory(db, { ownerId, workspaceId, where: t, entry: entry("x.md"), author: agentAuthor, mode: "add" })).toMatchObject({
    error: "An entry x.md exists already.",
  });
  expect(await writeMemory(db, { ownerId, workspaceId, where: t, entry: entry("y.md"), author: agentAuthor, mode: "update" })).toMatchObject({
    error: "There is no entry y.md.",
  });
  expect(
    await writeMemory(db, { ownerId, workspaceId, where: { scope: "table", tableId: "tbl_other" }, entry: entry("x.md"), author: agentAuthor, mode: "add" }),
  ).toEqual({
    error: "Not found",
  });
  await expect(call(router.memories.list, { scope: "agent", agentId: "agt_other" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await writeMemory(db, { ownerId, workspaceId, where: a, entry: entry("x.md"), author: agentAuthor, mode: "add" });
  await call(router.tables.delete, { id: table.id }, { context });
  await call(router.agents.delete, { id: agent.id }, { context });
  expect(await db.select().from(memories)).toEqual([]);
  expect(await db.select().from(memoryRevisions)).toEqual([]);
});

test("accept, an agent's next write clearing it, a person's write making the person the author", async () => {
  const { db, ownerId, workspaceId, agentAuthor } = await setup();
  const where = { scope: "workspace" as const };
  const added = await writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md"), author: agentAuthor, mode: "add" });
  const id = (added as { id: string }).id;
  expect(await acceptMemory(db, ownerId, workspaceId, id, 1)).toEqual({ id });
  expect((await listMemory(db, workspaceId, where))[0]!.acceptedAt).toBeInstanceOf(Date);
  await writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "Changed"), author: agentAuthor, mode: "update" });
  expect((await listMemory(db, workspaceId, where))[0]!.acceptedAt).toBeNull();
  await writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "Mine"), author: { type: "user" }, mode: "upsert" });
  const [row] = await listMemory(db, workspaceId, where);
  expect([row!.author, row!.acceptedAt]).toEqual([{ type: "user" }, null]);
  expect(await acceptMemory(db, ownerId, workspaceId, id, row!.revision)).toMatchObject({ error: "Only an agent's entry, not removed, can be accepted." });
});

test("accept takes the revision the person read: one an agent rewrote since isn't accepted", async () => {
  const { db, ownerId, workspaceId, agentAuthor } = await setup();
  const where = { scope: "workspace" as const };
  const { id } = (await writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "Open 9 to 5."), author: agentAuthor, mode: "add" })) as {
    id: string;
  };
  await writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "Rewritten"), author: agentAuthor, mode: "update" });
  expect(await acceptMemory(db, ownerId, workspaceId, id, 1)).toMatchObject({ error: expect.any(String) });
  expect((await listMemory(db, workspaceId, where))[0]!.acceptedAt).toBeNull();
  expect(await acceptMemory(db, ownerId, workspaceId, id, 2)).toEqual({ id });
});

test("revert brings back the previous revision with its author, and of a first revision removes the entry", async () => {
  const { db, ownerId, workspaceId, agentAuthor } = await setup();
  const where = { scope: "workspace" as const };
  const { id } = (await writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "Agent's"), author: agentAuthor, mode: "add" })) as { id: string };
  await acceptMemory(db, ownerId, workspaceId, id, 1);
  await writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "Person's"), author: { type: "user" }, mode: "upsert" });
  await revertMemory(db, ownerId, workspaceId, id);
  const [row] = await listMemory(db, workspaceId, where);
  // Not an acceptance: the agent's revision waits for one again.
  expect([row!.body, row!.author, row!.acceptedAt, row!.revision]).toEqual(["Agent's", agentAuthor, null, 3]);

  const { id: first } = (await writeMemory(db, { ownerId, workspaceId, where, entry: entry("y.md", "Only"), author: agentAuthor, mode: "add" })) as {
    id: string;
  };
  await revertMemory(db, ownerId, workspaceId, first);
  expect((await listMemory(db, workspaceId, where)).map((e) => e.path)).toEqual(["x.md"]);
  await restoreMemory(db, ownerId, workspaceId, first);
  expect((await listMemory(db, workspaceId, where)).map((e) => [e.path, e.body])).toEqual([
    ["x.md", "Agent's"],
    ["y.md", "Only"],
  ]);
});

test("an entry an agent removed is skipped and restored by the owner with its last body; a later add at its path brings it back", async () => {
  const { context, db, ownerId, workspaceId, agentAuthor } = await setup();
  const where = { scope: "workspace" as const };
  const { id } = (await writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "Last"), author: agentAuthor, mode: "add" })) as { id: string };
  expect(await removeMemory(db, ownerId, workspaceId, where, "x.md", agentAuthor)).toBe(true);
  expect(await removeMemory(db, ownerId, workspaceId, where, "x.md", agentAuthor)).toBe(false);
  expect(await listMemory(db, workspaceId, where)).toEqual([]);
  const listed = await call(router.memories.list, where, { context });
  expect(listed.removed.map((e) => [e.path, e.author.type])).toEqual([["x.md", "agent"]]);
  await call(router.memories.restore, { id }, { context });
  expect((await listMemory(db, workspaceId, where)).map((e) => [e.body, e.author])).toEqual([["Last", agentAuthor]]);
  await removeMemory(db, ownerId, workspaceId, where, "x.md", agentAuthor);
  expect(await writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "Again"), author: agentAuthor, mode: "add" })).toEqual({ id });
  await expect(call(router.memories.restore, { id }, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("two adds of one path at once: one lands; two updates: both revisions kept", async () => {
  const { db, ownerId, workspaceId, agentAuthor } = await setup();
  const where = { scope: "workspace" as const };
  const adds = await Promise.all([
    writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "A"), author: agentAuthor, mode: "add" }),
    writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "B"), author: agentAuthor, mode: "add" }),
  ]);
  expect(adds.filter((r) => "error" in r)).toMatchObject([{ error: "An entry x.md exists already." }]);
  await Promise.all([
    writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "C"), author: agentAuthor, mode: "update" }),
    writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "D"), author: agentAuthor, mode: "update" }),
  ]);
  const [row] = await listMemory(db, workspaceId, where);
  const revisions = await db.select().from(memoryRevisions).where(eq(memoryRevisions.memoryId, row!.id));
  expect(revisions.map((r) => r.revision).sort()).toEqual([1, 2, 3]);
  expect(row!.body).toBe(revisions.find((r) => r.revision === 3)!.body);
});

test("the index groups by type, by path in each group", () => {
  const e = (path: string, type: "business" | "practice" | "fact" | "reference") => ({ path, name: path, description: "d", type });
  expect(memoryIndex([e("z.md", "fact"), e("b.md", "reference"), e("a.md", "fact"), e("p.md", "practice")])).toBe(
    "How work is done:\n- [p.md](p.md): d\n\nFacts:\n- [a.md](a.md): d\n- [z.md](z.md): d\n\nWhere things are:\n- [b.md](b.md): d",
  );
  expect(memoryIndex([])).toBe("");
});

test("a write's span and metric carry its scope, operation and result, never its content", async () => {
  const { context } = await setup();
  const t = await captureTelemetry();
  onTestFinished(() => stopTelemetry());
  const where = { scope: "workspace" as const };
  const secret = { path: "sentinel-path.md", name: "sentinel-name", description: "sentinel-description", type: "fact", body: "sentinel-body" };
  await call(router.memories.write, { where, entry: secret }, { context });
  await expect(call(router.memories.write, { where, entry: { ...secret, path: "sentinel-bad.txt" } }, { context })).rejects.toThrow();
  const span = t.spans().find((s) => s.name === "memory.write")!;
  expect(span.attributes).toMatchObject({ "dispand.memory.scope": "workspace", "dispand.memory.op": "add", "dispand.result": "ok" });
  const points = await t.metrics();
  expect(points).toContainEqual({
    name: "dispand.memory.writes",
    attributes: { "dispand.memory.scope": "workspace", "dispand.memory.op": "add", "dispand.result": "ok" },
  });
  expect(points).toContainEqual({
    name: "dispand.memory.writes",
    attributes: { "dispand.memory.scope": "workspace", "dispand.memory.op": "add", "dispand.result": "refused" },
  });
  expect(await t.all()).not.toContain("sentinel");
});

test("every memory write is one memory.written row with its actor, a refused one none, and no path, name or body", async () => {
  const { db, ownerId, workspaceId, agent, table, agentAuthor } = await setup();
  const rows = async () => (await db.select().from(audit).where(eq(audit.action, "memory.written")).orderBy(audit.id)).map((r) => r);
  const where = { scope: "table" as const, tableId: table.id };
  const user: MemoryAuthor = { type: "user" };
  const e = entry("secret/path.md", "Sentinel body");
  const added = (await writeMemory(db, { ownerId, workspaceId, where, entry: e, author: user, mode: "add" })) as { id: string };
  await writeMemory(db, { ownerId, workspaceId, where, entry: { ...e, body: "Sentinel two" }, author: agentAuthor, mode: "update" });
  await acceptMemory(db, ownerId, workspaceId, added.id, 2);
  await revertMemory(db, ownerId, workspaceId, added.id);
  await removeMemory(db, ownerId, workspaceId, where, "secret/path.md", agentAuthor);
  await restoreMemory(db, ownerId, workspaceId, added.id);
  const got = await rows();
  expect(got.map((r) => [r.details.operation, r.actor.type, r.actorAgentId, r.jobId])).toEqual([
    ["add", "user", null, null],
    ["update", "job", agent.id, "run_1"],
    ["accept", "user", null, null],
    ["revert", "user", null, null],
    ["remove", "job", agent.id, "run_1"],
    ["restore", "user", null, null],
  ]);
  for (const r of got)
    expect(r).toMatchObject({ resourceType: "memory", resourceId: added.id, result: "ok", details: { memoryId: added.id, scope: "table", tableId: table.id } });
  // A write at the agent's scope names the agent.
  await writeMemory(db, { ownerId, workspaceId, where: { scope: "agent", agentId: agent.id }, entry: entry("a.md"), author: user, mode: "add" });
  expect((await rows()).at(-1)!.details).toMatchObject({ scope: "agent", agentId: agent.id });
  for (let i = 0; i < MAX_MEMORY_ENTRIES; i++)
    await writeMemory(db, { ownerId, workspaceId, where: { scope: "workspace" }, entry: entry(`w${i}.md`), author: user, mode: "add" });
  const before = (await rows()).length;
  expect(await writeMemory(db, { ownerId, workspaceId, where: { scope: "workspace" }, entry: entry("over.md"), author: user, mode: "add" })).toHaveProperty(
    "error",
  );
  await writeMemory(db, { ownerId, workspaceId, where, entry: entry("../bad.md"), author: user, mode: "add" });
  await writeMemory(db, { ownerId, workspaceId, where, entry: e, author: user, mode: "add" });
  await writeMemory(db, { ownerId, workspaceId, where, entry: entry("missing.md"), author: user, mode: "update" });
  expect(await rows()).toHaveLength(before);
  const text = JSON.stringify(await rows());
  for (const secret of ["secret/path.md", "Sentinel", "Name of"]) expect(text).not.toContain(secret);
});

test("a scope's memory is its workspace's: another member's entry is the same entry, another workspace's path is free", async () => {
  const { context, db, ownerId, workspaceId, agentAuthor } = await setup();
  await db.insert(user).values({ id: "user_bo", name: "Bo", email: "bo@example.com" });
  const where = { scope: "workspace" } as const;
  await writeMemory(db, { ownerId: "user_bo", workspaceId, where, entry: entry("x.md", "Bo's"), author: { type: "user" }, mode: "add" });
  expect(await writeMemory(db, { ownerId, workspaceId, where, entry: entry("x.md", "Mine"), author: agentAuthor, mode: "add" })).toMatchObject({
    error: "An entry x.md exists already.",
  });
  expect((await listMemory(db, workspaceId, where)).map((e) => e.body)).toEqual(["Bo's"]);
  // The memory page lists the workspace's entries too.
  expect((await call(router.memories.list, where, { context })).entries.map((e) => e.body)).toEqual(["Bo's"]);
  await db.insert(workspaces).values({ id: "sibling", organizationId: context.organizationId });
  expect(await writeMemory(db, { ownerId, workspaceId: "sibling", where, entry: entry("x.md", "Elsewhere"), author: agentAuthor, mode: "add" })).toHaveProperty(
    "id",
  );
  expect((await listMemory(db, "sibling", where)).map((e) => e.body)).toEqual(["Elsewhere"]);
  expect(await removeMemory(db, ownerId, workspaceId, where, "x.md", agentAuthor)).toBe(true);
  expect(await listMemory(db, workspaceId, where)).toEqual([]);
});
