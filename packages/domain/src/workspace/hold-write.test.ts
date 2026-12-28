// @module-tag long-running
import { eq, like, sql } from "drizzle-orm";
import { call } from "@orpc/server";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import type { Db, Tx } from "../db/client.ts";
import { inSnapshot, openDb } from "../db/client.ts";
import * as schema from "../db/schema.ts";
import { errorCode } from "../log.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, jobIdentity, launchedStep, ownerContext, secondWorkspace, setHeld } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "./authorize.ts";
import { heldRefusal } from "./gate.ts";
import { closeCall, openCall } from "./open-calls.ts";
import { lockHold, markHeld, pastHold } from "./hold.ts";
import { sweepAudit } from "../audit/sweep.ts";
import { inScope, SYSTEM } from "../db/scope.ts";

// The database refuses every write into a held workspace (migration `hold_triggers`): on every table of a
// workspace, whatever path writes, and with nothing between a write that was let through and the hold.

const { audit, runs, tables, workspaces } = schema;

/** The tables that belong to no workspace, each with whose they are. */
const EXEMPT: Record<string, string> = {
  user: "a person's",
  account: "a person's sign-in",
  session: "a person's sign-in",
  two_factor: "a person's sign-in",
  verification: "Better Auth's, of a person's session",
  organizations: "the organization's",
  organization_members: "the organization's: what changes who is in it asks the hold itself",
  oauth_client: "the install's",
  oauth_client_assertion: "the install's",
  oauth_client_resource: "the install's",
  oauth_resource: "the install's",
  oauth_consent: "a person's",
  push_keys: "the install's",
  push_subscriptions: "a person's browser",
  notification_settings: "a person's, for every workspace they are in",
  import_parts: "an uploaded archive that waits, encrypted, to be loaded into a workspace held for a move (`imports/staged.ts`)",
  held_deliveries: "what a webhook sent a held workspace, kept apart from it until its release (`triggers/webhooks.ts`)",
};
/** A script's tokens and a connected app's: a delete always passes, so that revoking one or signing out works at once, held or not. */
const TOKENS = ["access_tokens", "oauth_access_token", "oauth_refresh_token"];

async function triggersOf(db: Db): Promise<Map<string, string[]>> {
  const found = await db.execute(sql`
    select c.relname as "table", coalesce(array_agg(t.tgname::text order by t.tgname) filter (where t.tgname like 'dispand\\_held\\_%' and t.tgenabled = 'O'), '{}') as "triggers"
    from pg_class c left join pg_trigger t on t.tgrelid = c.oid where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace group by c.relname`);
  return new Map((found as unknown as { rows: { table: string; triggers: string[] }[] }).rows.map((r) => [r.table, r.triggers]));
}
const ALL = ["dispand_held_delete", "dispand_held_insert", "dispand_held_update"];
/** The tables without every trigger of the hold that aren't exempt, and the exempt ones that have some or are gone. */
const uncovered = (found: Map<string, string[]>) => [
  ...[...found]
    .filter(([table, triggers]) => {
      if (table in EXEMPT) return triggers.length > 0;
      return triggers.join() !== (TOKENS.includes(table) ? ["dispand_held_insert", "dispand_held_update"] : ALL).join();
    })
    .map(([table]) => table),
  ...Object.keys(EXEMPT).filter((table) => !found.has(table)),
];

test("every table that belongs to a workspace refuses a held one's writes, or is listed here with whose it is", async () => {
  const { db } = await ownerContext();
  expect(
    uncovered(await triggersOf(db)),
    `a table without the hold's triggers: give it them in a migration, or list it in EXEMPT with whose it is $(see docs/architecture/workspace-archive.md#adding-a-table-or-a-field)`,
  ).toEqual([]);
  // A new table fails the line above until it has its triggers, or its reason.
  onTestFinished(() => db.execute(sql`drop table if exists hold_new`).then(() => {}));
  await db.execute(sql`create table hold_new (workspace_id text)`);
  expect(uncovered(await triggersOf(db))).toEqual(["hold_new"]);
});

/** The owner's requests, naming their organization, as an install with several workspaces needs. */
const named = (owner: Awaited<ReturnType<typeof ownerContext>>) => ({
  ...owner,
  headers: new Headers({ cookie: owner.headers.get("cookie")!, [ORGANIZATION_HEADER]: owner.organizationId, [WORKSPACE_HEADER]: owner.workspaceId }),
});

const HELD = { code: "FORBIDDEN", data: { key: "workspace.held", values: { workspace: "Main workspace" } } };
/** What `work` was refused with: the hold's error, or whether it went through. */
const refused = (work: Promise<unknown>) =>
  work.then(
    () => "went through",
    (err: unknown) => heldRefusal(err) ?? errorCode(err) ?? String(err),
  );

const NOTE = { path: "note.md", name: "Note", description: "", type: "reference" as const, body: "", author: { type: "user" } as never, revision: 1 };

/** One row, at least, in a table reached by each of the ways a table names its workspace. */
async function furnished(owner: Awaited<ReturnType<typeof ownerContext>>) {
  const { db, ownerId, workspaceId } = owner;
  const { runId } = await jobIdentity(owner);
  const step = await launchedStep(db, runId);
  const table = await call(router.tables.create, { name: "Leads" }, { context: owner });
  await call(router.rows.create, { tableId: table.id, values: {} }, { context: owner });
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  const of = { ownerId, workspaceId };
  await db.insert(schema.messages).values({ id: "m1", runId, stepRunId: step.id, role: "assistant", text: "Here." });
  await db.insert(schema.messageParts).values({ messageId: "m1", text: "Here." });
  await db.insert(schema.artifacts).values({ id: "a1", runId, stepRunId: step.id, messageId: "m1", title: "Chart", format: "svg", code: "<svg/>" });
  await db.insert(schema.artifactConsents).values({ artifactId: "a1", userId: ownerId });
  await db.insert(schema.conversationReads).values({ conversationId: runId, source: "memory" });
  await db.insert(schema.cloudSessions).values({ id: "cs1", stepRunId: step.id, harnessId: "h", start: {} as never, items: [], status: "idle" });
  await db.insert(schema.spending).values({ id: "sp1", workspaceId, scope: "workspace" });
  const notice = {
    placement: "notifications" as const,
    kind: "notice" as const,
    status: "pending" as const,
    payload: { kind: "notice", notice: "upgrade", budgetCents: 1, jobLimitCents: null } as never,
  };
  await db.insert(schema.questions).values({ id: "q1", spendingId: "sp1", ...notice });
  await call(router.push.subscribe, { endpoint: "https://push.example.com/1", keys: { p256dh: "k", auth: "a" }, language: "en" }, { context: owner });
  const [device] = await db.select().from(schema.pushSubscriptions);
  await db.insert(schema.pushDeliveries).values({ questionId: "q1", subscriptionId: device!.id });
  await db.insert(schema.pushFailureDeliveries).values({ runId, subscriptionId: device!.id });
  await db.insert(schema.notes).values({ id: "no1", runId, addresseeId: ownerId, text: "Done." });
  await db.insert(schema.notePushDeliveries).values({ noteId: "no1", subscriptionId: device!.id });
  await db.insert(schema.emailSends).values({ userId: ownerId, workspaceId, sentAt: new Date() });
  await db.insert(schema.emailDeliveries).values({ questionId: "q1", userId: ownerId });
  await db.insert(schema.emailFailureDeliveries).values({ runId, userId: ownerId });
  await db
    .insert(schema.triggers)
    .values({ id: "t1", ownerId, agentId: run!.agentId!, kind: "webhook", name: "Hook", config: { kind: "webhook" }, enabled: false });
  await db.insert(schema.pollItems).values({ id: "i1", ownerId, triggerId: "t1", itemId: "1", content: "{}", firstSeen: new Date(), status: "refused" });
  await call(router.workflows.create, { name: "Note" }, { context: owner });
  const page = { id: "pg1", ...of, title: "Board" };
  await db.insert(schema.pages).values(page as never);
  await db.insert(schema.pagePins).values({ pageId: "pg1", userId: ownerId } as never);
  await db.insert(schema.marketplaces).values({ id: "mk1", ...of, name: "Ours", url: "https://git.example.com/a.git" } as never);
  await db.insert(schema.plugins).values({ id: "pl1", ...of, marketplaceId: "mk1", name: "kit", description: "", components: {} } as never);
  await db.insert(schema.pluginFiles).values({ pluginId: "pl1", path: "a.txt", content: Buffer.from("") } as never);
  await db.insert(schema.skillPackages).values({ id: "sk1", ...of, name: "notes", description: "" } as never);
  await db.insert(schema.skillFiles).values({ packageId: "sk1", path: "a.txt", content: Buffer.from("") } as never);
  const app = "https://app.example.com/client.json";
  await db.insert(schema.oauthClient).values({ id: "cl1", clientId: app, redirectUris: ["https://app.example.com/cb"] } as never);
  await db
    .insert(schema.connectorGrants)
    .values({ id: "cg1", userId: ownerId, organizationId: owner.organizationId, workspaceId, clientId: app, label: "App" });
  await db.insert(schema.oauthRefreshToken).values({ id: "rt1", token: "h1", clientId: app, userId: ownerId, referenceId: "cg1", scopes: [] });
  await db.insert(schema.oauthAccessToken).values({ id: "at1", token: "h2", clientId: app, userId: ownerId, referenceId: "cg1", refreshId: "rt1", scopes: [] });
  await db.insert(schema.modelPrices).values({ harnessId: (await harnessIn(db, workspaceId, ownerId)).harnessId, model: "m", free: true });
  await db.insert(schema.memories).values({ id: "me1", ...of, scope: "workspace", ...NOTE });
  await db.insert(schema.memoryRevisions).values({ id: "mr1", memoryId: "me1", ...NOTE });
  await db.insert(schema.teams).values({ id: "tm1", workspaceId, name: "Ops" });
  await db.insert(schema.teamMembers).values({ teamId: "tm1", userId: ownerId });
  return { runId, tableId: table.id };
}

test("while a workspace is held, an insert, an update and a delete are refused on each way a table names it, and none once released", async () => {
  const owner = await ownerContext();
  const { db } = owner;
  await furnished(owner);
  const covered = [...(await triggersOf(db))].filter(([, triggers]) => triggers.length).map(([table]) => table);
  const functions = async (tableNames: string[]) => {
    const found = await db.execute(sql`select distinct p.proname from pg_trigger t join pg_proc p on p.oid = t.tgfoid
      where t.tgname like 'dispand\\_held\\_%' and t.tgrelid::regclass::text in ${tableNames.map((t) => t)}`);
    return (found as unknown as { rows: { proname: string }[] }).rows.map((r) => r.proname).sort();
  };
  const filled: string[] = [];
  for (const table of covered) {
    const found = await db.execute(sql.raw(`select exists (select 1 from "${table}") as "some"`));
    if ((found as unknown as { rows: { some: boolean }[] }).rows[0]!.some) filled.push(table);
  }
  // Each function found its workspace from a row of a table it serves.
  expect(await functions(filled)).toEqual(await functions(covered));
  /** Each write in a transaction undone, so that one let through changes nothing. */
  const undone = (statement: string) =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw(statement));
      throw new Error("undone");
    });
  const columnOf = async (table: string) => {
    const found = await db.execute(
      sql`select column_name from information_schema.columns where table_schema = 'public' and table_name = ${table} and is_generated = 'NEVER' and is_identity = 'NO' limit 1`,
    );
    return (found as unknown as { rows: { column_name: string }[] }).rows[0]!.column_name;
  };
  const attempts = async () => {
    const said: string[] = [];
    for (const table of filled.filter((t) => !TOKENS.includes(t))) {
      const column = await columnOf(table);
      // A runner's report of itself passes a hold, and so does a write that changes nothing of the rest (`runner_drain`): its name doesn't.
      const update = table === "runners" ? `update "runners" set "name" = "name" || '.'` : `update "${table}" set "${column}" = "${column}"`;
      for (const statement of [update, `delete from "${table}"`]) {
        const answer = await refused(undone(statement));
        // Or by a row that still names it, before the trigger is reached.
        if (typeof answer === "string" && answer !== "23503") said.push(`${statement}: ${answer}`);
      }
    }
    return said;
  };
  await setHeld(owner, true);
  expect(await attempts()).toEqual([]);
  // An insert, on a table that names its workspace and on one that a row above does.
  const inserts = [
    () => db.insert(tables).values({ id: "tb2", workspaceId: owner.workspaceId, ownerId: owner.ownerId, name: "More" } as never),
    () => db.insert(schema.memoryRevisions).values({ id: "mr2", memoryId: "me1", ...NOTE, revision: 2 }),
  ];
  for (const insert of inserts) expect(await refused(insert().then())).toMatchObject(HELD);
  // A write of no row is none, and another's workspace isn't held.
  await db.delete(tables).where(eq(tables.id, "none"));
  await db.insert(workspaces).values({ id: "ws_b", organizationId: owner.organizationId });
  await db.insert(tables).values({ id: "tb_b", workspaceId: "ws_b", ownerId: owner.ownerId, name: "Theirs" } as never);
  // A row moved into it, or out of it, is a write of both.
  expect(await refused(db.update(tables).set({ workspaceId: owner.workspaceId }).where(eq(tables.id, "tb_b")).then())).toMatchObject(HELD);
  await setHeld(owner, false);
  expect((await attempts()).filter((a) => a.endsWith("undone")).length).toBeGreaterThan(filled.length);
  for (const insert of inserts) await insert();
});

test("a connected app's tokens are issued and rotated in no held workspace, and end there at once", async () => {
  const owner = await ownerContext();
  const { db, ownerId } = owner;
  await furnished(owner);
  const { oauthAccessToken: access, oauthRefreshToken: refresh, session } = schema;
  await db.insert(session).values({ id: "s1", userId: ownerId, token: "t1", expiresAt: new Date(Date.now() + 60_000) });
  await db.update(refresh).set({ sessionId: "s1" });
  await setHeld(owner, true);
  const row = { clientId: "https://app.example.com/client.json", userId: ownerId, scopes: [] };
  const issues = [
    () =>
      db
        .insert(refresh)
        .values({ ...row, id: "rt2", token: "h3", referenceId: "cg1" })
        .then(),
    () =>
      db
        .insert(access)
        .values({ ...row, id: "at2", token: "h4", referenceId: "cg1" })
        .then(),
    // What the plugin writes on the token a refresh uses up.
    () => db.update(refresh).set({ revoked: new Date(), rotatedAt: new Date() }).then(),
  ];
  for (const issue of issues) expect(await refused(issue())).toMatchObject(HELD);
  // One of no grant is no workspace's.
  await db.insert(refresh).values({ ...row, id: "rt3", token: "h5" });
  // Signed out, revoked, deleted.
  await db.delete(session).where(eq(session.id, "s1"));
  await db.update(refresh).set({ revoked: new Date() });
  await db.delete(access);
  expect(await db.select({ id: refresh.id, sessionId: refresh.sessionId }).from(refresh).where(eq(refresh.id, "rt1"))).toEqual([
    { id: "rt1", sessionId: null },
  ]);
  await db.delete(refresh);
  await setHeld(owner, false);
  await issues[0]!();
});

test("only the hold's own mark and its Audit, or the whole workspace's deletion, pass it, for that workspace and that transaction", async () => {
  const owner = await ownerContext();
  const { db, workspaceId, organizationId } = owner;
  const { tableId } = await furnished(owner);
  await db.insert(workspaces).values({ id: "ws_b", organizationId });
  await setHeld(owner, true);
  await setHeld({ ...owner, workspaceId: "ws_b" }, true);
  const rename = (tx: Tx | Db, id = workspaceId) => tx.update(workspaces).set({ name: "New" }).where(eq(workspaces.id, id));
  const touch = (tx: Tx | Db) => tx.update(tables).set({ name: "New" }).where(eq(tables.id, tableId));
  const past = (what: "mark" | "delete", work: (tx: Tx) => Promise<unknown>) =>
    refused(
      db.transaction(async (tx) => {
        await pastHold(tx, what, workspaceId);
        await work(tx);
        throw new Error("undone");
      }),
    );
  // Without it, nobody lifts the hold by writing the row.
  expect(await refused(db.update(workspaces).set({ heldAt: null }).then())).toMatchObject({ code: "FORBIDDEN" });
  expect(await past("mark", async (tx) => rename(tx))).toBe("Error: undone");
  expect(await past("mark", async (tx) => touch(tx))).toMatchObject(HELD);
  expect(await past("mark", async (tx) => rename(tx, "ws_b"))).toMatchObject({ code: "FORBIDDEN" });
  expect(await past("delete", async (tx) => touch(tx))).toBe("Error: undone");
  expect(await past("delete", async (tx) => rename(tx, "ws_b"))).toMatchObject({ code: "FORBIDDEN" });
  // Gone with its transaction.
  expect(await refused(rename(db).then())).toMatchObject(HELD);

  // Set in one place of the code.
  const src = join(import.meta.dirname, "..");
  const naming = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
    (f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts") && readFileSync(join(src, f), "utf8").includes("dispand.past_hold"),
  );
  // And in the migrations' own transaction.
  expect(naming.sort()).toEqual([join("db", "client.ts"), join("workspace", "hold.ts")]);

  // The owner deletes it held, as a move leaves it.
  const context = { ...named(owner), deleteWorkspaces: true };
  expect(await call(router.organization.deleteWorkspace, { workspaceId, name: "Main workspace" }, { context })).toEqual({ deleted: true });
  expect(await db.select({ id: workspaces.id }).from(workspaces)).toEqual([{ id: "ws_b" }]);
});

test("a transaction that reads one moment writes in no workspace, held or not: it would miss a hold that came since", async () => {
  const { db, workspaceId, ownerId } = await ownerContext();
  const values = { id: "tb1", workspaceId, ownerId, name: "More" } as never;
  for (const isolationLevel of ["repeatable read", "serializable"] as const) {
    const failed = await db
      .transaction((tx) => tx.insert(tables).values(values), { isolationLevel })
      .then(
        () => "went through",
        (err: unknown) => errorCode(err),
      );
    expect(failed).toBe("25000");
  }
  // The product's own only read, which the database holds them to. A new one fails here until it is looked at.
  const src = join(import.meta.dirname, "..");
  const sites = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.ts$/.test(f) && !f.endsWith(".test.ts"))
    .flatMap((f) =>
      readFileSync(join(src, f), "utf8")
        .split("\n")
        .filter((l) => /isolationLevel|set transaction/i.test(l))
        .map((l) => [f, l.includes('accessMode: "read only"')]),
    )
    .sort();
  expect(sites).toEqual([
    [join("db", "client.ts"), true],
    [join("pages", "reads.ts"), true],
    [join("workflows", "conversations.ts"), true],
  ]);
});

/** A second pool on the test's database: another process. */
async function another(db: Db): Promise<Db> {
  const [{ name }] = ((await db.execute(sql`select current_database() as name`)) as unknown as { rows: [{ name: string }] }).rows;
  const url = new URL(process.env.DISPAND_TEST_DATABASE_URL!);
  url.pathname = `/${name}`;
  const other = await openDb(url.toString());
  onTestFinished(async () => (other as unknown as { $client: { end(): Promise<void> } }).$client.end());
  return other;
}
const gate = () => {
  let open!: () => void;
  return { opened: new Promise<void>((resolve) => (open = resolve)), open };
};
const waitingLocks = async (db: Db) =>
  ((await db.execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`)) as unknown as { rows: { n: number }[] })
    .rows[0]!.n;

test.runIf(onPostgres)("a hold waits for a write under way, and one snapshot after it has every write that committed; a later write is refused", async () => {
  const owner = await ownerContext();
  const { db, workspaceId, ownerId } = owner;
  const other = await another(db);
  const add = (at: Tx | Db, id: string) => at.insert(tables).values({ id, workspaceId, ownerId, name: id } as never);
  const names = async (at: Tx | Db) => (await at.select({ id: tables.id }).from(tables)).map((t) => t.id).sort();
  const [wrote, finish] = [gate(), gate()];
  // Its transaction open, its lock taken.
  const writing = db.transaction(async (tx) => {
    await add(tx, "before");
    wrote.open();
    await finish.opened;
    await add(tx, "before_too");
  });
  await wrote.opened;
  let held = false;
  const holding = setHeld({ ...owner, db: other }, true).then(() => (held = true));
  await vi.waitFor(async () => expect(await waitingLocks(db)).toBe(1));
  // One that comes while the hold waits, waits behind it.
  const late = refused(add(db, "late").then());
  await vi.waitFor(async () => expect(await waitingLocks(db)).toBe(2));
  expect(held).toBe(false);
  // The write under way goes on, past the hold that waits for it.
  finish.open();
  await writing;
  await holding;
  expect(await late).toMatchObject(HELD);
  await inSnapshot(db, async (tx) => {
    expect(await names(tx)).toEqual(["before", "before_too"]);
    expect(await refused(add(other, "after").then())).toMatchObject(HELD);
    expect(await names(tx)).toEqual(["before", "before_too"]);
  });
  await setHeld({ ...owner, db: other }, false);
  await add(db, "after");
});

test.runIf(onPostgres)("a sweep that waits for a hold placed meanwhile leaves its workspace's rows, and takes the others'", async () => {
  const { a, b } = await secondWorkspace(await ownerContext());
  const { db } = a;
  const other = await another(db);
  const now = new Date();
  for (const { workspaceId } of [a, b])
    await db.insert(audit).values({
      ...{ id: `old_${workspaceId}`, workspaceId, ownerId: a.ownerId, at: new Date(now.getTime() - 800 * 86_400_000) },
      ...{ actor: { type: "scheduler" }, action: "job.started", resourceType: "job", result: "ok", details: {} },
    } as never);
  const [marked, commit] = [gate(), gate()];
  const holding = other.transaction(async (tx) => {
    await lockHold(tx, a.workspaceId);
    await markHeld(tx, { workspaceId: a.workspaceId, ownerId: a.ownerId, hold: true, now });
    marked.open();
    await commit.opened;
  });
  await marked.opened;
  // It read both rows as due, the hold not committed yet.
  const sweeping = inScope(SYSTEM, () => sweepAudit(db, now));
  await vi.waitFor(async () => expect(await waitingLocks(db)).toBe(1));
  commit.open();
  await holding;
  await sweeping;
  expect((await db.select({ id: audit.id }).from(audit).where(like(audit.id, "old_%"))).map((r) => r.id)).toEqual([`old_${a.workspaceId}`]);
});

test.runIf(onPostgres)("a write that began before the hold, with nothing written yet, is refused as it writes", async () => {
  const owner = await ownerContext();
  const { db, workspaceId, ownerId } = owner;
  const [read, held] = [gate(), gate()];
  const saving = refused(
    db.transaction(async (tx) => {
      // What a person's save checks first: it isn't held.
      const [w] = await tx.select({ heldAt: workspaces.heldAt }).from(workspaces).where(eq(workspaces.id, workspaceId));
      expect(w!.heldAt).toBeNull();
      read.open();
      await held.opened;
      await tx.insert(tables).values({ id: "tb1", workspaceId, ownerId, name: "Late" } as never);
    }),
  );
  await read.opened;
  await setHeld(owner, true);
  held.open();
  expect(await saving).toMatchObject(HELD);
  expect(await db.select().from(tables)).toEqual([]);
});

test.runIf(onPostgres)("a hold that waits too long for the workspace's writes says to try again, and holds nothing", async () => {
  const owner = named(await ownerContext());
  const { db, workspaceId, ownerId } = owner;
  const [wrote, finish] = [gate(), gate()];
  const writing = db.transaction(async (tx) => {
    await tx.insert(tables).values({ id: "tb1", workspaceId, ownerId, name: "Import" } as never);
    wrote.open();
    await finish.opened;
  });
  await wrote.opened;
  const tried = await call(router.organization.holdWorkspace, { workspaceId }, { context: owner }).catch((err: unknown) => err);
  finish.open();
  await writing;
  expect(tried).toMatchObject({ code: "CONFLICT", data: { key: "workspace.holdBusy" } });
  expect(await db.select({ heldAt: workspaces.heldAt }).from(workspaces)).toEqual([{ heldAt: null }]);
  expect(await call(router.organization.holdWorkspace, { workspaceId }, { context: owner })).toEqual({ held: true });
});

test("a tool's call is written before it goes, which a hold refuses", async () => {
  const owner = await ownerContext();
  const { db, workspaceId } = owner;
  await db.insert(schema.tools).values({ id: "tool_mail", workspaceId, name: "Mail", kind: "http", url: "https://mail.example.com" } as never);
  const open = async () => Object.keys((await db.select({ calls: schema.tools.openCalls }).from(schema.tools))[0]!.calls);
  const mail = eq(schema.tools.id, "tool_mail");
  const [first, second] = [await openCall(db, mail, new Date(Date.now() - 3600_000)), await openCall(db, mail)];
  // What a dead process left an hour ago went with the next one's write.
  expect(first).not.toBe(second);
  expect(await open()).toEqual([second]);
  const third = await openCall(db, mail);
  await closeCall(db, "tool_mail", second);
  expect(await open()).toEqual([third]);
  await setHeld(owner, true);
  expect(await refused(openCall(db, mail))).toMatchObject(HELD);
});

test("an organization's change leaves a held workspace's Audit as it is, and the others take their row", async () => {
  const { a } = await secondWorkspace(await ownerContext());
  await setHeld(a, true);
  await call(router.organization.rename, { name: "Acme" }, { context: a });
  expect(await a.db.select({ workspaceId: audit.workspaceId }).from(audit).where(eq(audit.action, "workspace.organizationRenamed"))).toEqual([
    { workspaceId: "ws_b" },
  ]);
});
