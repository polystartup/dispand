import { call } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import type { Db } from "../db/client.ts";
import {
  attachments,
  audit,
  events,
  memories,
  organizations,
  pages,
  runs,
  spending,
  spendingLimits,
  tables,
  tools,
  toolSignInAgents,
  toolSignIns,
  workspaceMembers,
  workspaces,
} from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";

// Deleting a workspace leaves nothing of it: every table that names a workspace is emptied for it, whatever
// referenced its rows, and the workspace left keeps all of its own.

/** The rows of a raw query (`execute` returns them untyped on either driver). */
const rowsOf = <T>(result: unknown) => (result as { rows: T[] }).rows;

/** The tables with a `workspace_id`, from the migrated database. */
async function workspaceTables(db: Db): Promise<string[]> {
  const rows = await db.execute(
    sql`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'workspace_id' order by 1`,
  );
  return rowsOf<{ table_name: string }>(rows).map((r) => r.table_name);
}

/** Foreign keys that don't go with what they reference (`no action` or `restrict`), into what a deletion removes. */
async function blocking(db: Db): Promise<string[]> {
  const rows = await db.execute(sql`
    select c.conrelid::regclass::text || '.' || a.attname || ' -> ' || c.confrelid::regclass::text as fk
    from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    where c.contype = 'f' and c.connamespace = 'public'::regnamespace and c.confdeltype in ('a', 'r')
      and c.confrelid::regclass::text in ('workspaces', 'runs', 'workflows', 'agents', 'harnesses', 'tools', 'runners', 'tables')
    order by 1`);
  return rowsOf<{ fk: string }>(rows).map((r) => r.fk);
}

test("every table that names a workspace goes with it: by its cascade, or deleted first in `deleteWorkspaceIn`", async () => {
  const { db } = await ownerContext();
  // A new table with a `workspace_id` and no cascade, or one that holds on to what a deletion removes, fails here
  // until `deleteWorkspaceIn` deletes it in its order and this list says so.
  expect(await blocking(db)).toEqual([
    "agent_tools.tool_id -> tools",
    "agents.harness_id -> harnesses",
    "agents.workspace_id -> workspaces",
    "fields.references_table_id -> tables",
    "harnesses.runner_id -> runners",
    "runners.workspace_id -> workspaces",
    "runs.workspace_id -> workspaces",
    "tools.runner_id -> runners",
    "workflows.workspace_id -> workspaces",
  ]);
  // Each one is a foreign key of the workspace's own row: a table with the column and no key would be left behind.
  const keyed = await db.execute(
    sql`select distinct c.conrelid::regclass::text as t from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
        where c.contype = 'f' and c.confrelid = 'workspaces'::regclass and a.attname = 'workspace_id' order by 1`,
  );
  expect(rowsOf<{ t: string }>(keyed).map((r) => r.t)).toEqual(await workspaceTables(db));
});

test("the organization's owner deletes a workspace and everything in it, its Jobs stopped first; the other keeps all of its own", async () => {
  const owner = await ownerContext();
  const { db, ownerId } = owner;
  const { a, b } = await secondWorkspace(owner);
  const [on, onA] = [
    { ...b, deleteWorkspaces: true },
    { ...a, deleteWorkspaces: true },
  ];
  const fill = async (as: typeof b, workspaceId: string) => {
    const { runnerId } = await runnerWithClis(as);
    const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: as });
    const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: as });
    const trigger = (config: object) =>
      call(router.triggers.create, { agentId: agent.id, name: "Go", instructions: "Work.", config: config as never }, { context: as });
    const button = await trigger({ kind: "manual", placement: "button" });
    await trigger({ kind: "schedule", cron: "0 9 * * *", timezone: "UTC" });
    const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context: as });
    const workflow = await call(router.workflows.create, { name: "Ship" }, { context: as });
    await call(router.runs.start, { workflowId: workflow.id }, { context: as });
    const table = await call(router.tables.create, { name: "Clients" }, { context: as });
    await db
      .insert(attachments)
      .values({ id: `file_${workspaceId}`, workspaceId, ownerId, tableId: table.id, name: "a.txt", mime: "application/octet-stream", size: 5, image: false });
    await as.files.put(ownerId, `file_${workspaceId}`, new Uint8Array(5));
    await db.insert(memories).values({
      id: `mem_${workspaceId}`,
      ownerId,
      workspaceId,
      agentId: agent.id,
      scope: "agent",
      path: "notes.md",
      name: "Notes",
      description: "",
      type: "reference",
      body: "",
      author: { type: "user" },
      revision: 1,
    });
    await db.insert(spendingLimits).values({ id: `lim_${workspaceId}`, workspaceId, kind: "budget", scope: "workspace", period: "month", amountCents: 100 });
    await db
      .insert(spending)
      .values({ id: `sp_${workspaceId}`, workspaceId, scope: "workspace", periodStart: new Date(0), periodEnd: new Date(1), settledMicros: 1 });
    await db.insert(events).values({
      id: `evt_${workspaceId}`,
      workspaceId,
      tableId: table.id,
      rowId: "row",
      operation: "updated",
      changedFieldIds: [],
      before: {},
      after: {},
      actor: { type: "user", userId: ownerId },
    });
    const mail = {
      name: "Mail",
      kind: "http",
      url: "https://mail.example.com/mcp",
      transport: "streamable-http",
      auth: "oauth",
      signInMode: "private",
    } as const;
    await db.insert(tools).values({ id: `tool_${workspaceId}`, workspaceId, ownerId, ...mail });
    await db
      .insert(toolSignIns)
      .values({ id: `signin_${workspaceId}`, workspaceId, toolId: `tool_${workspaceId}`, userId: ownerId, oauthSealed: "x", oauthStatus: "connected" });
    await db.insert(toolSignInAgents).values({ signInId: `signin_${workspaceId}`, agentId: agent.id, revision: 1 });
    await db.insert(pages).values({ id: `page_${workspaceId}`, workspaceId, ownerId, title: "Board" });
    return { runId };
  };
  await personContext(owner, "sam", "member");
  await db.insert(workspaceMembers).values({ workspaceId: "ws_b", userId: "sam", role: "member" });
  const inA = await fill(a, owner.workspaceId);
  const inB = await fill(b, "ws_b");
  expect((await db.select({ status: runs.status }).from(runs).where(eq(runs.id, inB.runId)))[0]!.status).toBe("running");

  const mia = await personContext(owner, "mia", "manager");
  const tables = await workspaceTables(db);
  const count = async (workspaceId: string) =>
    Object.fromEntries(
      await Promise.all(
        tables.map(
          async (t) =>
            [
              t,
              Number(rowsOf<{ n: string }>(await db.execute(sql`select count(*) as n from ${sql.identifier(t)} where workspace_id = ${workspaceId}`))[0]!.n),
            ] as const,
        ),
      ),
    );
  const before = await count("ws_b");
  // What this test fills: the rest have no way in from here, and go by the cascade the first test checks.
  expect(Object.keys(before).filter((t) => before[t]! > 0)).toEqual(
    expect.arrayContaining([
      "agents",
      "attachments",
      "audit",
      "events",
      "harnesses",
      "memories",
      "pages",
      "runners",
      "runs",
      "spending",
      "spending_limits",
      "tables",
      "tool_sign_ins",
      "tools",
      "workflows",
      "workspace_members",
    ]),
  );
  const keptA = await count(owner.workspaceId);
  const used = async () => (await db.select({ used: organizations.filesUsedBytes }).from(organizations))[0]!.used;
  expect(await used()).toBe(10);

  // Refused: by a manager, from a Job, where the install doesn't offer it, for a name that isn't the workspace's.
  await expect(
    call(router.organization.deleteWorkspace, { workspaceId: "ws_b", name: "ws_b" }, { context: { ...mia, deleteWorkspaces: true } }),
  ).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  const job = { runId: inA.runId, ownerId, workspaceId: owner.workspaceId, agentId: "agent" };
  await expect(call(router.organization.deleteWorkspace, { workspaceId: "ws_b", name: "" }, { context: { ...on, job } })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  const name = (await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, "ws_b")))[0]!.name;
  await expect(call(router.organization.deleteWorkspace, { workspaceId: "ws_b", name }, { context: b })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await call(router.organization.workspaceDeletion, undefined, { context: b })).toEqual({ offered: false });
  expect(await call(router.organization.workspaceDeletion, undefined, { context: on })).toEqual({ offered: true });
  await expect(call(router.organization.deleteWorkspace, { workspaceId: "ws_b", name: `${name}!` }, { context: on })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  expect(await count("ws_b")).toEqual(before);

  // From the other workspace's tab, typed with spaces around it.
  expect(await call(router.organization.deleteWorkspace, { workspaceId: "ws_b", name: ` ${name} ` }, { context: onA })).toEqual({ deleted: true });
  for (const [t, n] of Object.entries(await count("ws_b"))) expect(n, t).toBe(0);
  // Its agents' rows name no workspace: they go with the sign-in.
  expect(await db.select({ id: toolSignInAgents.signInId }).from(toolSignInAgents)).toEqual([{ id: `signin_${owner.workspaceId}` }]);
  const afterA = await count(owner.workspaceId);
  expect({ ...afterA, audit: keptA.audit }).toEqual(keptA);
  expect(await db.select({ id: workspaces.id }).from(workspaces)).toEqual([{ id: owner.workspaceId }]);
  // Its files are given back to the organization's usage, and gone from the store.
  expect(await used()).toBe(5);
  expect(await owner.files.read(ownerId, "file_ws_b")).toBeNull();
  expect(await owner.files.read(ownerId, `file_${owner.workspaceId}`)).not.toBeNull();
  // The workspace left records it, by its owner, with ids and counts only.
  expect(
    await db
      .select({ actor: audit.actor, details: audit.details })
      .from(audit)
      .where(and(eq(audit.action, "workspace.deleted"))),
  ).toEqual([{ actor: { type: "user", userId: ownerId }, details: { workspaceId: "ws_b", jobs: 2 } }]);
  // The last workspace stays.
  const [last] = await db.select({ name: workspaces.name }).from(workspaces);
  await expect(call(router.organization.deleteWorkspace, { workspaceId: owner.workspaceId, name: last!.name }, { context: onA })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "workspace.deletionLast" },
  });
});

test("a workspace is deleted with a table a trigger that is on watches: only the table's own deletion is refused", async () => {
  const owner = await ownerContext();
  const { db } = owner;
  const { b } = await secondWorkspace(owner);
  const context = { ...b, deleteWorkspaces: true };
  const { runnerId } = await runnerWithClis(context);
  const harness = await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context });
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", bundles: ["data"] }, { context });
  const table = await call(router.tables.create, { name: "Clients" }, { context });
  await call(router.tables.setPrimitive, { id: table.id, primitive: true }, { context });
  await call(
    router.triggers.create,
    { agentId: agent.id, name: "New client", instructions: "Welcome them.", config: { kind: "primitive", tableId: table.id, operations: ["created"] } },
    { context },
  );
  await expect(call(router.tables.delete, { id: table.id }, { context })).rejects.toMatchObject({ data: { key: "data.table.watched" } });
  const [{ name }] = (await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, "ws_b"))) as [{ name: string }];
  expect(await call(router.organization.deleteWorkspace, { workspaceId: "ws_b", name }, { context })).toEqual({ deleted: true });
  expect(await db.select({ id: tables.id }).from(tables).where(eq(tables.id, table.id))).toEqual([]);
});
