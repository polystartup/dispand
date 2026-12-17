import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { PLATFORM_TOOLS } from "../platform/tools.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";
import { buildPage } from "./build.ts";
import { PAGE_POWERS, type Powers } from "./powers.ts";

// `pages.use`: a page's code makes only the calls its approved version declares, on the tables it
// declares, with the rights of the person who has it open.

async function setup() {
  const owner = await ownerContext();
  const { runnerId } = await runnerWithClis(owner);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: owner });
  const agent = await call(router.agents.create, { name: "Builder", harnessId: harness.id, systemPrompt: "" }, { context: owner });
  const table = async (name: string) => {
    const { id, fields } = await call(router.tables.create, { name }, { context: owner });
    const row = await call(router.rows.create, { tableId: id, values: { [fields[0]!.id]: `${name} 1` } }, { context: owner });
    return { id, nameField: fields[0]!.id, rowId: row.id };
  };
  const page = async (powers: Powers) =>
    (
      await owner.db.transaction((tx) =>
        buildPage(tx, { workspaceId: owner.workspaceId, title: "Stock", code: "<p>Stock</p>", powers, agentId: agent.id, approvedBy: owner.ownerId }),
      )
    ).id;
  const use = (id: string, name: string, input: Record<string, unknown> = {}, context = owner, version = 1) =>
    call(router.pages.use, { id, version, call: name, input }, { context });
  return { owner, stock: await table("Stock"), salaries: await table("Salaries"), page, use };
}

test("every power's calls are reads of the platform that any member makes", () => {
  for (const { calls } of Object.values(PAGE_POWERS))
    for (const name of calls) {
      const tool = PLATFORM_TOOLS.find((t) => t.name === name);
      expect(tool, name).toMatchObject({ path: expect.stringMatching(/^\w+\.\w+$/) });
      expect([tool!.grant, tool!.write], name).toEqual([undefined, undefined]);
    }
});

test("a page reads the tables it declares for any member, and answers nothing of another", async () => {
  const s = await setup();
  const id = await s.page({ read: [s.stock.id] });
  const pat = await personContext(s.owner, "pat", "member");
  expect(await s.use(id, "tables_list", {}, pat)).toEqual([expect.objectContaining({ id: s.stock.id, rowCount: 1 })]);
  expect(await s.use(id, "tables_get", { id: s.stock.id }, pat)).toMatchObject({ name: "Stock" });
  expect(await s.use(id, "rows_list", { tableId: s.stock.id }, pat)).toMatchObject({ total: 1, rows: [{ id: s.stock.rowId }] });
  expect(await s.use(id, "rows_get", { id: s.stock.rowId }, pat)).toMatchObject({ id: s.stock.rowId });
  const refused = { code: "FORBIDDEN", data: { key: "pages.notAllowed" } };
  await expect(s.use(id, "tables_get", { id: s.salaries.id })).rejects.toMatchObject(refused);
  await expect(s.use(id, "rows_list", { tableId: s.salaries.id })).rejects.toMatchObject(refused);
  await expect(s.use(id, "rows_get", { id: s.salaries.rowId })).rejects.toMatchObject(refused);
  // A name in a reference cell is another table's: left out of the rows it declares.
  const ref = await call(
    router.fields.create,
    { tableId: s.stock.id, name: "Paid", type: "reference", referencesTableId: s.salaries.id },
    { context: s.owner },
  );
  await call(router.rows.update, { id: s.stock.rowId, values: { [ref.id]: s.salaries.rowId } }, { context: s.owner });
  expect(await s.use(id, "rows_list", { tableId: s.stock.id })).toMatchObject({ references: {} });
  expect(JSON.stringify(await s.use(id, "rows_list", { tableId: s.stock.id }))).not.toContain("Salaries 1");
});

test("a page makes no call its version doesn't declare, whatever its person may do", async () => {
  const s = await setup();
  const id = await s.page({ read: "all" });
  expect(await s.use(id, "rows_list", { tableId: s.salaries.id })).toMatchObject({ total: 1 });
  const refused = { code: "FORBIDDEN", data: { key: "pages.notAllowed" } };
  for (const [name, input] of [
    ["rows_delete", { ids: [s.stock.rowId] }],
    ["tables_delete", { id: s.stock.id }],
    ["agents_list", {}],
    ["pages_build", {}],
    ["constructor", {}],
  ] as const)
    await expect(s.use(id, name, input), name).rejects.toMatchObject(refused);
  await expect(s.use(await s.page({}), "tables_list")).rejects.toMatchObject(refused);
  expect(await call(router.rows.list, { tableId: s.stock.id }, { context: s.owner })).toMatchObject({ total: 1 });
  // Its input is checked as the call's own.
  await expect(s.use(id, "rows_list", { tableId: s.stock.id, limit: 501 })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: expect.stringMatching(/^validation\./) },
  });
});

test("only the page's latest version makes calls, only a built page, and only in its workspace", async () => {
  const s = await setup();
  const id = await s.page({ read: "all" });
  await expect(s.use(id, "tables_list", {}, s.owner, 2)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "pages.newVersion" } });
  const widgets = await call(router.pages.create, { title: "Mine" }, { context: s.owner });
  await expect(s.use(widgets.id, "tables_list")).rejects.toMatchObject({ code: "NOT_FOUND" });
  const { b: elsewhere } = await secondWorkspace(s.owner);
  await expect(s.use(id, "tables_list", {}, elsewhere)).rejects.toMatchObject({ code: "NOT_FOUND" });
});
