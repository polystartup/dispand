import { call } from "@orpc/server";
import type pg from "pg";
import { expect, onTestFinished, test } from "vitest";
import { currentScope, SYSTEM } from "../db/scope.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, secondWorkspace } from "../runners/test-support.ts";

test("search only returns accessible records, including field-name and memory-body matches", async () => {
  const owner = await ownerContext();
  const pat = await personContext(owner, "pat", "member");
  const { harnessId } = await harnessIn(owner.db, owner.workspaceId, owner.ownerId);
  const { agentId } = await call(router.agents.ensureAssistant, { harnessId }, { context: owner });
  const page = await call(router.pages.create, { title: "Budget %" }, { context: owner });
  const table = await call(router.tables.create, { name: "Expenses" }, { context: owner });
  const field = await call(router.fields.create, { tableId: table.id, name: "Budget limit", type: "text" }, { context: owner });
  const entry = { path: "budget.md", type: "fact" as const, name: "Policy", description: "Purchasing", body: "budget data" };
  const shared = await call(router.memories.write, { where: { scope: "workspace" }, entry }, { context: owner });
  const personal = await call(router.memories.write, { where: { scope: "person", agentId }, entry }, { context: owner });
  const find = (context: typeof owner | typeof pat, query: string) => call(router.search.resources, { query }, { context });
  for (const context of [owner, pat]) expect((await find(context, "Stem")).agents).toEqual([{ id: agentId, name: "Stem" }]);
  const mine = await find(owner, "BUDGET");
  expect(mine.pages).toEqual([{ id: page.id, name: "Budget %" }]);
  expect(mine.memories.map((r) => r.id).sort()).toEqual([shared.id, personal.id].sort());
  const theirs = await find(pat, "budget");
  expect(theirs.pages).toEqual([]);
  expect(theirs.memories).toEqual([{ id: shared.id, name: "Policy", scope: "workspace", tableId: null, agentId: null }]);
  expect(theirs.tables).toEqual([]);
  expect(theirs.fields).toEqual([{ id: field.id, name: "Budget limit", tableId: table.id, tableName: "Expenses" }]);
  expect((await find(pat, "pat@example.com")).people).toEqual([]);
  expect((await find(owner, "pat@example.com")).people).toEqual([{ id: "pat", name: "pat" }]);
  expect(await find(pat, "%")).toMatchObject({ tables: [], fields: [] });
  const kept = await call(router.workflows.create, { name: "Budget review" }, { context: owner });
  const gone = await call(router.workflows.create, { name: "Budget old" }, { context: owner });
  await call(router.workflows.delete, { id: gone.id }, { context: owner });
  for (const context of [owner, pat]) expect((await find(context, "budget")).workflows).toEqual([{ id: kept.id, name: "Budget review" }]);
  const { b } = await secondWorkspace(owner);
  expect(Object.values(await find(b, "budget")).flat()).toEqual([]);
  await call(router.workspace.removePerson, { organizationId: owner.organizationId, workspaceId: owner.workspaceId, userId: "pat" }, { context: owner });
  await expect(find(pat, "budget")).rejects.toMatchObject({ code: expect.stringMatching(/NOT_FOUND|FORBIDDEN/) });
});

test.skipIf(!onPostgres)("one workspace search checks out a single PostgreSQL connection for every resource group", async () => {
  const owner = await ownerContext();
  const pool = (owner.db as unknown as { $client: pg.Pool }).$client;
  let catalogCheckouts = 0;
  const acquired = () => {
    const scope = currentScope();
    if (scope && scope !== SYSTEM && scope.workspaceId === owner.workspaceId) catalogCheckouts++;
  };
  pool.on("acquire", acquired);
  onTestFinished(() => {
    pool.off("acquire", acquired);
  });
  await call(router.search.resources, { query: "missing" }, { context: owner });
  expect(catalogCheckouts).toBe(1);
});
