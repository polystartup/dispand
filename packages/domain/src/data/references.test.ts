import { call } from "@orpc/server";
import { expect, test } from "vitest";
import { rows as rowsTable, tables as tablesTable, user, organizations, workspaces } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { rowLabels, writeRow } from "./rows.ts";

/** Clients, and Matters with a reference to a client; one client and one matter that points at it. */
async function setup() {
  const context = await ownerContext();
  const clients = await call(router.tables.create, { name: "Clients" }, { context });
  const clientName = (await call(router.tables.get, { id: clients.id }, { context })).fields[0]!;
  const matters = await call(router.tables.create, { name: "Matters" }, { context });
  const client = await call(router.fields.create, { tableId: matters.id, name: "Client", type: "reference", referencesTableId: clients.id }, { context });
  const ada = await call(router.rows.create, { tableId: clients.id, values: { [clientName.id]: "Ada" } }, { context });
  const matter = await call(router.rows.create, { tableId: matters.id, values: { [client.id]: ada.id } }, { context });
  return { context, clients, clientName, matters, client, ada, matter };
}

test("a reference field names its table; its cell holds the id of one of that table's rows", async () => {
  const s = await setup();
  expect(s.client).toMatchObject({ type: "reference", referencesTableId: s.clients.id });
  expect(s.matter.values[s.client.id]).toBe(s.ada.id);
  // A row of another table, a row of nobody, and something that isn't an id: refused.
  const other = await call(router.rows.create, { tableId: s.matters.id }, { context: s.context });
  for (const value of [other.id, "row_missing", 42]) {
    await expect(call(router.rows.update, { id: s.matter.id, values: { [s.client.id]: value } }, { context: s.context })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  }
  // Empty is allowed.
  expect((await call(router.rows.update, { id: s.matter.id, values: { [s.client.id]: null } }, { context: s.context })).values[s.client.id]).toBeNull();
});

test("a reference's label is the row's whole first field, cut only for who asks so", async () => {
  const s = await setup();
  const first = { tableId: s.clients.id, name: "Story", type: "long-text" as const };
  const story = await call(router.fields.create, first, { context: s.context });
  await call(router.fields.reorder, { tableId: s.clients.id, fieldIds: [story.id, s.clientName.id] }, { context: s.context });
  const text = "a".repeat(20_000);
  await call(router.rows.update, { id: s.ada.id, values: { [story.id]: text } }, { context: s.context });
  expect((await call(router.rows.get, { id: s.matter.id }, { context: s.context })).references[s.ada.id]!.label).toBe(text);
  expect(
    (await rowLabels(s.context.db, { type: "user", userId: s.context.ownerId, workspaceId: s.context.workspaceId }, [s.ada.id], 500))[s.ada.id]!.label,
  ).toBe("a".repeat(500));
});

test("a reference field can't point at another workspace's table, or at nothing", async () => {
  const s = await setup();
  await s.context.db.insert(user).values({ id: "user_other", name: "Eve", email: "eve@example.com" });
  await s.context.db.insert(organizations).values({ id: "org_other" });
  await s.context.db.insert(workspaces).values({ id: "ws_other", organizationId: "org_other" });
  await s.context.db.insert(tablesTable).values({ id: "table_eve", ownerId: "user_other", workspaceId: "ws_other", name: "Eve's" } as never);
  for (const referencesTableId of ["table_eve", "table_missing", undefined]) {
    await expect(
      call(
        router.fields.create,
        { tableId: s.matters.id, name: `R ${referencesTableId}`, type: "reference", ...(referencesTableId ? { referencesTableId } : {}) },
        { context: s.context },
      ),
    ).rejects.toMatchObject({
      code: referencesTableId ? "NOT_FOUND" : "BAD_REQUEST",
    });
  }
  // Only a reference field names a table.
  await expect(
    call(router.fields.create, { tableId: s.matters.id, name: "Note", type: "text", referencesTableId: s.clients.id }, { context: s.context }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("deleting a row clears the references to it, in the same transaction", async () => {
  const s = await setup();
  await call(router.rows.delete, { ids: [s.ada.id] }, { context: s.context });
  expect((await call(router.rows.get, { id: s.matter.id }, { context: s.context })).values[s.client.id]).toBeNull();
});

test("a table another table's reference field points at can't be deleted", async () => {
  const s = await setup();
  await expect(call(router.tables.delete, { id: s.clients.id }, { context: s.context })).rejects.toMatchObject({
    code: "CONFLICT",
    message: expect.stringContaining("Matters"),
  });
  // Once the field goes, the table can.
  await call(router.fields.delete, { id: s.client.id }, { context: s.context });
  await call(router.tables.delete, { id: s.clients.id }, { context: s.context });
  expect(
    await s.context.db
      .select()
      .from(rowsTable)
      .where(undefined as never),
  ).toHaveLength(1);
});

test("a listed row's references come with a label: the first field of the row they name", async () => {
  const s = await setup();
  const listed = await call(router.rows.list, { tableId: s.matters.id }, { context: s.context });
  expect(listed.references).toEqual({ [s.ada.id]: { label: "Ada", tableId: s.clients.id } });
  expect((await call(router.rows.get, { id: s.matter.id }, { context: s.context })).references).toEqual({
    [s.ada.id]: { label: "Ada", tableId: s.clients.id },
  });
});

test("text becomes a reference when it is a row's id; a retype to a reference clears the cells", async () => {
  const { parseCellText, convertCells } = await import("./fields.ts");
  const field = { id: "f", name: "Client", type: "reference" as const, choices: [], referencesTableId: "table_c" };
  expect(parseCellText(field, " row_01ABC ")).toEqual({ ok: true, value: "row_01ABC" });
  expect(parseCellText(field, "Ada")).toMatchObject({ ok: false });
  expect(convertCells(["Ada"], { id: "f", name: "x", type: "text", choices: [] }, field, () => "c").cells).toEqual([null]);
});

test("a field retyped from a reference to text names no table any more", async () => {
  const s = await setup();
  await call(router.fields.retype, { id: s.client.id, type: "text", dryRun: false }, { context: s.context });
  // Its cells are text now: deleting the row they used to name changes nothing, and the table can go.
  await call(router.rows.delete, { ids: [s.ada.id] }, { context: s.context });
  expect((await call(router.rows.get, { id: s.matter.id }, { context: s.context })).values[s.client.id]).toBe(s.ada.id);
  await call(router.tables.delete, { id: s.clients.id }, { context: s.context });
  await expect(call(router.fields.retype, { id: s.client.id, type: "reference", dryRun: true }, { context: s.context })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
});

// On PGlite's one connection the writes run one after the other; on PostgreSQL they interleave.
test.each([{ primitive: false }, { primitive: true }])(
  "two rows saved at once, each linked to the other, both land (primitive: $primitive)",
  async ({ primitive }) => {
    const s = await setup();
    const last = await call(
      router.fields.create,
      { tableId: s.clients.id, name: "Last matter", type: "reference", referencesTableId: s.matters.id },
      { context: s.context },
    );
    if (primitive) for (const { id } of [s.clients, s.matters]) await call(router.tables.setPrimitive, { id, primitive }, { context: s.context });
    const pairs = await Promise.all(
      Array.from({ length: 30 }, async () => ({
        client: await call(router.rows.create, { tableId: s.clients.id }, { context: s.context }),
        matter: await call(router.rows.create, { tableId: s.matters.id }, { context: s.context }),
      })),
    );
    const writes = await Promise.allSettled(
      pairs.flatMap(({ client, matter }) => [
        call(router.rows.update, { id: matter.id, values: { [s.client.id]: client.id } }, { context: s.context }),
        call(router.rows.update, { id: client.id, values: { [last.id]: matter.id } }, { context: s.context }),
      ]),
    );
    expect(writes.filter((w) => w.status === "rejected")).toEqual([]);
  },
);

// Needs two connections at once, which PGlite hasn't.
test.skipIf(!onPostgres)("a row is deleted while a write names both it and a row linked to it", async () => {
  const s = await setup();
  const previous = await call(
    router.fields.create,
    { tableId: s.matters.id, name: "Previous", type: "reference", referencesTableId: s.matters.id },
    { context: s.context },
  );
  const write = {
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    tableId: s.matters.id,
    actor: { type: "user" as const, userId: s.context.ownerId },
  };
  await s.context.db.transaction(async (tx) => {
    // The write holds the matter; the delete takes the client, then clears the matter's link to it.
    await writeRow(tx, { ...write, values: { [previous.id]: s.matter.id } });
    const deleted = call(router.rows.delete, { ids: [s.ada.id] }, { context: s.context });
    deleted.catch(() => {});
    await Promise.race([deleted, new Promise((resolve) => setTimeout(resolve, 500))]);
    // Waiting on each other here would be a deadlock.
    expect(await writeRow(tx, { ...write, values: { [s.client.id]: s.ada.id } })).toMatchObject({ problem: { key: "data.row.noRow" } });
    await deleted;
  });
  expect((await call(router.rows.get, { id: s.matter.id }, { context: s.context })).values[s.client.id]).toBeNull();
});

// Needs two connections at once, which PGlite hasn't.
test.skipIf(!onPostgres)("a type change is previewed while a write names two of the table's rows", async () => {
  const s = await setup();
  const second = await call(
    router.fields.create,
    { tableId: s.matters.id, name: "Second client", type: "reference", referencesTableId: s.clients.id },
    { context: s.context },
  );
  const bob = await call(router.rows.create, { tableId: s.clients.id }, { context: s.context });
  const write = {
    ownerId: s.context.ownerId,
    workspaceId: s.context.workspaceId,
    tableId: s.matters.id,
    rowId: s.matter.id,
    actor: { type: "user" as const, userId: s.context.ownerId },
  };
  await s.context.db.transaction(async (tx) => {
    // The write holds the later client; the preview takes both, the earlier first.
    await writeRow(tx, { ...write, values: { [second.id]: bob.id } });
    const preview = call(router.fields.retype, { id: s.clientName.id, type: "number", dryRun: true }, { context: s.context });
    preview.catch(() => {});
    await Promise.race([preview, new Promise((resolve) => setTimeout(resolve, 500))]);
    // Waiting on each other here would be a deadlock.
    expect(await writeRow(tx, { ...write, values: { [s.client.id]: s.ada.id } })).toHaveProperty("row");
    await preview;
  });
});

// On PGlite's one connection the deletes run one after the other; on PostgreSQL they interleave.
test("two rows deleted at once, each linked to the other, both go", async () => {
  const s = await setup();
  const last = await call(
    router.fields.create,
    { tableId: s.clients.id, name: "Last matter", type: "reference", referencesTableId: s.matters.id },
    { context: s.context },
  );
  for (let i = 0; i < 10; i++) {
    const client = await call(router.rows.create, { tableId: s.clients.id }, { context: s.context });
    const matter = await call(router.rows.create, { tableId: s.matters.id, values: { [s.client.id]: client.id } }, { context: s.context });
    await call(router.rows.update, { id: client.id, values: { [last.id]: matter.id } }, { context: s.context });
    const deletes = await Promise.allSettled([client, matter].map(({ id }) => call(router.rows.delete, { ids: [id] }, { context: s.context })));
    expect(deletes.filter((d) => d.status === "rejected")).toEqual([]);
  }
  expect((await call(router.rows.list, { tableId: s.clients.id }, { context: s.context })).total).toBe(1);
  expect((await call(router.rows.list, { tableId: s.matters.id }, { context: s.context })).total).toBe(1);
});
