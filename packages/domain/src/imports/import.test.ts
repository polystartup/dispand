// @module-tag long-running
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { call } from "@orpc/server";
import { and, eq, getTableName, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import type { MemoryArchive } from "../archive/entries.ts";
import { moveKey } from "../archive/envelope.ts";
import { FORMAT, KINDS, MANIFEST } from "../archive/format.ts";
import { history, MARK, setup, withHistory } from "../archive/test-fixture.ts";
import { all, decode, editManifest, forgeRecord } from "../archive/test-support.ts";
import { sweepAttachments } from "../data/files.ts";
import * as db from "../db/schema.ts";
import { setTenancy, shared } from "../db/scope.ts";
import { startExport } from "../exports/start.ts";
import { newId } from "../ids.ts";
import { english, type Message, rendered } from "../messages/index.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { personContext, secondWorkspace, setHeld } from "../runners/test-support.ts";
import { type ImportReview, type Receiving, reviewArchive } from "./review.ts";
import { NEW_HOLDS, WORKSPACE_TABLES } from "./start.ts";
import { stagePart, discard, MAX_PART_BYTES, receivedOf, roomFor, stagedArchive, sweepImports } from "./staged.ts";
import { accepted, confirmed, everything, folder, naming, type Owner, PASSPHRASE, review, run, sealed, send, setUp, upload } from "./test-support.ts";

let context: Owner;
beforeEach(async () => {
  context = await setUp();
});
/** The files of the install's store. */
const stored = async () =>
  (await readdir(context.filesDir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
const status = (at: Owner = context) => call(router.organization.importStatus, { workspaceId: at.workspaceId }, { context: at });

/** How many records of each kind the fixture has. */
async function fixtureCounts(archive: MemoryArchive) {
  const { counts } = JSON.parse(decode(archive.bytes.get(MANIFEST))) as { counts: Record<string, number> };
  const held = { ...setup(), ...history() } as Record<string, unknown[]>;
  // Of the setup and the history, by what was given; none of the data's records is in parts.
  return Object.fromEntries(
    KINDS.flatMap((kind) => {
      const count = kind === "texts" ? 0 : (held[kind]?.length ?? counts[kind] ?? 0);
      return count > 0 ? [[kind, count]] : [];
    }),
  );
}

test("a file uploaded in parts, one sent again after a cut, is reviewed with the exact counts, and nothing is written", async () => {
  await confirmed(context);
  const archive = await withHistory();
  const bytes = await sealed(archive);
  const part = Math.ceil(bytes.length / 4);
  expect(await status()).toMatchObject({ received: 0, part: MAX_PART_BYTES, refused: null });
  await send(context, 0, bytes.subarray(0, part));
  // The answer to the second part was lost: sent again, it is refused and says where to go on.
  await send(context, part, bytes.subarray(part, 2 * part));
  await expect(send(context, part, bytes.subarray(part, 2 * part))).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "import.offset", values: { received: 2 * part } },
  });
  await expect(send(context, 3 * part, bytes.subarray(3 * part))).rejects.toMatchObject({ code: "CONFLICT" });
  const { received } = await status();
  expect(received).toBe(2 * part);
  // From there, in parts of another size.
  await send(context, received, bytes.subarray(received));
  expect((await status()).received).toBe(bytes.length);

  const before = await everything(context);
  const found = accepted(await review(context));
  expect(found.counts).toEqual(await fixtureCounts(archive));
  expect(found).toMatchObject({
    ...{
      target: "empty",
      from: { workspace: expect.any(String) as string, purpose: "backup" },
      to: { workspace: "Main workspace", address: "https://dispand.test" },
    },
    // It comes from another address.
    repairs: { listed: [{ key: "archive.repair.notifications" }], more: 0 },
  });
  expect(await everything(context)).toEqual(before);
  expect(await readdir(context.exportsDir)).toEqual([]);
  if (process.env.SHOW_REVIEW) console.info(JSON.stringify(found, null, 1));
  // It waits to be loaded, until it is discarded.
  expect((await status()).received).toBe(bytes.length);
  await call(router.organization.importDiscard, { workspaceId: context.workspaceId }, { context });
  expect((await status()).received).toBe(0);
  await expect(review(context)).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "import.nothing" } });
});

/** A workspace with a table, its rows and a member's private memory. */
async function fill() {
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude", kind: "anthropic", model: "some-model", systemPrompt: "", apiKey: `${MARK}-key` },
    { context },
  );
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: `${MARK}-prompt` }, { context });
  await personContext(context, "mia", "member");
  await context.db.insert(db.memories).values({
    ...{ id: newId("mem"), workspaceId: context.workspaceId, ownerId: "mia", personId: "mia", agentId: agent.id, scope: "person", path: "likes.md" },
    ...{ name: "Likes", description: "What Mia likes", type: "reference", body: `${MARK}-private`, author: { type: "user" }, revision: 1 },
  });
  const table = await call(router.tables.create, { name: "Deals" }, { context });
  const field = await call(router.fields.create, { tableId: table.id, name: "Stage", type: "text" }, { context });
  await context.db
    .insert(db.rows)
    .values(Array.from({ length: 2000 }, (_, i) => ({ id: newId("row"), tableId: table.id, values: { [field.id]: `${MARK}-${i}` } })));
}
const exported = async (purpose: "move" | "backup", at: Owner = context) => {
  const { body } = await call(startExport, { workspaceId: at.workspaceId, purpose, passphrase: PASSPHRASE }, { context: at });
  return Buffer.concat(await all(body as AsyncIterable<Uint8Array>));
};

test("a workspace just made takes a file, and one that holds anything a new one doesn't is refused: another person, an invitation, a team, a table, an agent", async () => {
  const { workspaceId } = await call(router.workspace.create, { name: "Finance" }, { context });
  const at = { ...context, workspaceId, headers: naming(context.headers, { organizationId: context.organizationId, workspaceId }) };
  await confirmed(at);
  await send(at, 0, (await sealed(await withHistory())).subarray(0, 100));
  expect((await status(at)).refused).toBeNull();
  await personContext(context, "mia", "member");
  const some: [PgTable, Record<string, unknown>][] = [
    [db.workspaceMembers, { workspaceId, userId: "mia", role: "member" }],
    [
      db.workspaceInvitations,
      { id: "inv_1", workspaceId, inviterId: context.ownerId, email: "sam@example.com", role: "member", tokenHash: "x", expiresAt: new Date() },
    ],
    [db.teams, { id: "team_1", workspaceId, name: "Sales" }],
    [db.tables, { id: "tbl_1", workspaceId, name: "Deals" }],
  ];
  for (const [table, row] of some) {
    await context.db.insert(table).values(row as never);
    expect((await status(at)).refused, getTableName(table)).toEqual({ key: "import.notEmpty" });
    await context.db.delete(table);
    expect((await status(at)).refused, getTableName(table)).toBeNull();
  }
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude", kind: "anthropic", model: "some-model", systemPrompt: "", apiKey: "key" },
    { context: at },
  );
  expect((await status(at)).refused).toEqual({ key: "import.notEmpty" });
  await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "" }, { context: at });
  expect((await status(at)).refused).toEqual({ key: "import.notEmpty" });
});

test("what a new workspace may hold is told apart from the rest in every table that names a workspace, the migrated database's included", async () => {
  const { rows } = (await context.db.execute(
    sql`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'workspace_id' order by 1`,
  )) as unknown as { rows: { table_name: string }[] };
  const named = WORKSPACE_TABLES.map(({ table }) => getTableName(table));
  expect(named.toSorted()).toEqual(rows.map((r) => r.table_name));
  // Each is something the load deletes unasked: a table joins this list only for what every new workspace has.
  expect(
    [...NEW_HOLDS.keys()].map(getTableName).toSorted(),
    `NEW_HOLDS (imports/start.ts) holds only what every new workspace is made with $(see docs/architecture/workspace-archive.md#adding-a-table-or-a-field)`,
  ).toEqual(["audit", "import_parts", "marketplaces", "morning_summaries", "skill_packages", "workspace_members"]);
});

test("a workspace's own export comes back to the workspace it was moved from, and to no other that holds something", async () => {
  await fill();
  await confirmed(context);
  const backup = await exported("backup");
  await expect(send(context, 0, backup)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "import.notEmpty" } });
  expect((await status()).refused).toEqual({ key: "import.notEmpty" });
  const bytes = await exported("move");
  expect((await status()).refused).toBeNull();
  await upload(context, bytes);
  const before = await everything(context);
  const found = accepted(await review(context));
  expect(found).toMatchObject({
    ...{ target: "moved", from: { workspace: "Main workspace", address: "https://dispand.test", purpose: "move" } },
    counts: { people: 2, tables: 1, fields: 2, rows: 2000, agents: 1, harnesses: 1, privateMemories: 1, secrets: 1 },
    ...{
      accounts: { rule: "alone", accounts: 1, invitations: { listed: [], more: 0 } },
      signInAgain: { tools: { listed: [], more: 0 }, apps: { listed: [], more: 0 } },
    },
  });
  expect(await everything(context)).toEqual(before);
  // Released, it goes on by itself: nothing takes its place.
  await setHeld(context, false);
  await expect(review(context)).rejects.toMatchObject({ data: { key: "import.notEmpty" } });
  // Held for another reason than a move, neither.
  await setHeld(context, true);
  expect((await status()).refused).toEqual({ key: "workspace.held", values: { workspace: "Main workspace" } });
  await expect(review(context)).rejects.toMatchObject({ data: { key: "workspace.held" } });
});

test("only the organization's owner uploads or reviews a file, confirmed again: not a manager, a member or a Job, nor for another's workspace", async () => {
  const { workspaceId } = context;
  const bytes = await sealed(await withHistory());
  await expect(send(context, 0, bytes)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "export.notConfirmed" } });
  for (const ask of [review, run]) await expect(ask(context)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "export.notConfirmed" } });
  const as = async (id: string, role: "manager" | "member") => ({ ...context, headers: naming((await personContext(context, id, role)).headers, context) });
  const job = { ...context, job: { runId: "run_none", ownerId: context.ownerId, workspaceId, agentId: "agent_none" } };
  await confirmed(context);
  const asked = (at: Owner, id: string): (() => Promise<unknown>)[] => [
    () => send({ ...at, workspaceId: id }, 0, bytes),
    () => status({ ...at, workspaceId: id }),
    () => review({ ...at, workspaceId: id }),
    () => run({ ...at, workspaceId: id }),
    () => call(router.organization.importDiscard, { workspaceId: id }, { context: at }),
  ];
  for (const who of [await as("max", "manager"), await as("mia", "member"), job as Owner])
    for (const ask of asked(who, workspaceId)) await expect(ask()).rejects.toMatchObject({ code: "NOT_FOUND" });
  for (const id of ["ws_other", "../../etc"]) for (const ask of asked(context, id)) await expect(ask()).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await stored()).toEqual([]);
  const mine = ["organization.importStatus", "organization.importPart", "organization.importDiscard", "organization.importReview", "organization.importRun"];
  expect(ALL_TOOLS.filter((t) => t.path && mine.includes(t.path))).toEqual([]);
  // An upload may last longer than its confirmation; what reads the file asks for another. Without the people above, the workspace is empty again.
  await context.db.delete(db.workspaceMembers);
  await send(context, 0, bytes.subarray(0, 1000));
  await context.db.delete(db.verification);
  await send(context, 1000, bytes.subarray(1000));
  await expect(review(context)).rejects.toMatchObject({ data: { key: "export.notConfirmed" } });
});

test("while a file waits and is reviewed, nothing plain reaches the disk, and only the file stays there", async () => {
  await fill();
  await confirmed(context);
  const bytes = await exported("move");
  await upload(context, bytes);
  let seen = 0;
  const look = async () => {
    for (const dir of [context.filesDir, context.exportsDir])
      for (const file of await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])) {
        if (!file.isFile()) continue;
        const held = await readFile(join(file.parentPath, file.name)).catch(() => Buffer.alloc(0));
        if (held.length === 0) continue;
        if (dir === context.exportsDir) seen++;
        expect(held.includes(MARK), file.name).toBe(false);
        expect(held.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
      }
  };
  await look();
  let over = false;
  const reviewing = review(context).finally(() => (over = true));
  while (!over) await look();
  expect((await reviewing).ok).toBe(true);
  expect(seen).toBeGreaterThan(0);
  expect(await readdir(context.exportsDir)).toEqual([]);
  const [part, ...more] = await stored();
  expect(more).toEqual([]);
  expect(Buffer.compare(await readFile(part!), bytes)).toBe(0);
  // A file that isn't encrypted is refused before a byte of it is written.
  await call(router.organization.importDiscard, { workspaceId: context.workspaceId }, { context });
  await expect(send(context, 0, Buffer.from(`{"plain":"${MARK}"}`))).rejects.toMatchObject({ data: { key: "archive.notArchive" } });
  expect(await stored()).toEqual([]);
});

/** What this install says of itself where nothing else is asked for. */
const HERE: Receiving = {
  into: { organizationId: "org_here", workspaceId: "ws_here", ownerId: "user_here" },
  ...{
    workspace: "Here",
    target: "empty",
    alone: true,
    accountsOf: () => Promise.resolve(new Map()),
    ownerEmail: "ada@here.test",
    address: "https://here.test",
    filesLeft: null,
  },
};
/** The review of an archive under a move's key, as this install would receive it. */
async function reviewed(archive: MemoryArchive, receiving: Partial<Receiving> = {}, cut?: (bytes: Buffer) => Buffer): Promise<ImportReview> {
  const { identity, recipient } = await moveKey();
  const whole = await sealed(archive, { recipient });
  const bytes = cut ? cut(whole) : whole;
  const dir = await folder("import-key");
  const found = await reviewArchive({ bytes: chunks(bytes), size: bytes.length }, { identity }, dir, { ...HERE, ...receiving });
  expect(await readdir(dir)).toEqual([]);
  return found;
}
const addressOf = (archive: MemoryArchive) => (JSON.parse(decode(archive.bytes.get(MANIFEST))) as { address: string }).address;
async function* chunks(bytes: Buffer) {
  yield bytes;
}
async function refused(...asked: Parameters<typeof reviewed>): Promise<Message[]> {
  const found = await reviewed(...asked);
  if (found.ok) throw new Error("the file was accepted");
  for (const { key, values } of found.refused)
    for (const language of ["en", "fr"] as const) expect(rendered(language, key, values)).not.toMatch(/undefined|{{|(archive|import)\.\w/);
  return found.refused;
}

test("a file is refused with what is wrong and where: a newer format, a cut or a changed one, a value over its limit, an id of nothing, an id of a workspace", async () => {
  const newer = await withHistory();
  editManifest(newer, (m) => (m.format = FORMAT + 1));
  const [problem, ...others] = await refused(newer);
  expect([problem, others]).toEqual([{ key: "archive.newer", values: { format: FORMAT + 1, known: FORMAT } }, []]);
  expect(english(problem!.key, problem!.values)).toContain("Update this install");

  const whole = await withHistory();
  expect(await refused(whole, {}, (bytes) => bytes.subarray(0, bytes.length - 1000))).toEqual([{ key: "archive.cutShort" }]);
  const changed = (bytes: Buffer) => Buffer.from(bytes.map((byte, i) => (i === 70_000 ? byte ^ 1 : byte)));
  expect(await refused(whole, {}, changed)).toEqual([{ key: "archive.damaged" }]);

  const forged = async (kind: "agents" | "tables" | "jobs", id: string, edit: (record: Record<string, unknown>) => void) => {
    const archive = await withHistory();
    forgeRecord(archive, kind, id, edit);
    return refused(archive);
  };
  expect(await forged("agents", "ag1", (r) => (r.name = "x".repeat(5000)))).toEqual([
    { key: "archive.limit", values: { record: "ag1", at: "name", max: expect.any(Number) as number } },
  ]);
  expect(await forged("agents", "ag1", (r) => (r.harnessId = "h99"))).toEqual([
    { key: "archive.noRecord", values: { record: "ag1", at: "harnessId", id: "h99" } },
  ]);
  for (const key of ["workspaceId", "organizationId"]) {
    for (const [kind, id] of [
      ["tables", "t1"],
      ["jobs", "j1"],
    ] as const)
      expect(await forged(kind, id, (r) => (r[key] = context.workspaceId)), `${kind} ${key}`).toEqual([
        { key: "archive.unknownKey", values: { record: id, key } },
      ]);
    const named = await withHistory();
    editManifest(named, (m) => Object.assign(m, { [key]: context.workspaceId }));
    expect(await refused(named)).toEqual([{ key: "archive.unknownKey", values: { record: MANIFEST, key } }]);
  }
});

test("a page's approval never widens on the way: a power this install doesn't know, or one its rules refuse, refuses the file before anything is loaded", async () => {
  const forged = async (edit: (powers: Record<string, unknown>) => void) => {
    const archive = await withHistory();
    forgeRecord(archive, "pages", "pg1", (r) => edit((r.approvals as { powers: Record<string, unknown> }[])[0]!.powers));
    return refused(archive);
  };
  expect(await forged((powers) => (powers.sendMail = true))).toEqual([{ key: "archive.unknownKey", values: { record: "pg1", key: "sendMail" } }]);
  // A switch of no trigger and no agent: the rules here name one at least.
  expect(await forged((powers) => (powers.switchTriggers = {}))).toEqual([{ key: "archive.record", values: { record: "pg1", at: "approvals.0.powers" } }]);
});

// Loads or checks a whole file more than once: past a minute on a CI shard.
test("a wrong passphrase, and a file over what the organization may keep, are refused by the procedure as its answer", async () => {
  await confirmed(context);
  await upload(context, await sealed(await withHistory()));
  expect(await review(context, "another passphrase")).toEqual({ ok: false, refused: [{ key: "archive.wrongPassphrase" }] });
  await context.db.update(db.organizations).set({ filesQuotaBytes: 10 }).where(eq(db.organizations.id, context.organizationId));
  expect(await review(context)).toEqual({ ok: false, refused: [{ key: "import.filesLimit", values: { files: 1, left: 0 } }] });
  // Neither keeps the next one out.
  await context.db.update(db.organizations).set({ filesQuotaBytes: null }).where(eq(db.organizations.id, context.organizationId));
  expect((await review(context)).ok).toBe(true);
});

test("each repair is listed: a browser whose notifications this install can't go on with, for want of the key pair, at another address, or as it holds more than this workspace", async () => {
  const { pushSubscriptions } = history();
  const again = { listed: pushSubscriptions.map(({ id }) => ({ key: "archive.repair.notifications", values: { item: id } })), more: 0 };
  expect(again.listed.length).toBeGreaterThan(0);
  const whole = await withHistory();
  const without = await withHistory({ pushKeys: [] });
  const address = addressOf(whole);
  expect(accepted(await reviewed(whole, { address }))).toMatchObject({ repairs: { listed: [], more: 0 }, turnNotificationsOn: 0 });
  for (const found of [
    await reviewed(whole),
    await reviewed(whole, { address, alone: false }),
    await reviewed(without, { address }),
    await reviewed(without, { address, alone: false }),
  ])
    expect(accepted(found)).toMatchObject({ repairs: again, turnNotificationsOn: pushSubscriptions.length });
});

test("at another address, tools signed in by OAuth, apps and runners are said; at the same one, they go on", async () => {
  const archive = await withHistory();
  const address = addressOf(archive);
  const signedIn = setup().tools.flatMap((t) => ("auth" in t && t.auth === "oauth" && t.oauthStatus !== null ? [t.name] : []));
  const apps = history().connections.flatMap((c) => (c.endedAt === null ? [c.label] : []));
  const runners = setup().runners.filter((r) => r.revokedAt === null);
  expect([signedIn.length, apps.length, runners.length].every((n) => n > 0)).toBe(true);
  const elsewhere = accepted(await reviewed(archive));
  expect(elsewhere.signInAgain).toEqual({ tools: { listed: signedIn, more: 0 }, apps: { listed: apps, more: 0 } });
  expect(elsewhere.runners).toEqual({ listed: runners.map(({ name }) => ({ name, reconnects: false })), more: 0 });
  // Written otherwise, it is the same address.
  const here = accepted(await reviewed(archive, { address: `${address.replace(/\/$/, "")}/` }));
  expect(here.signInAgain).toEqual({ tools: { listed: [], more: 0 }, apps: { listed: [], more: 0 } });
  expect(here.runners.listed.filter((r) => r.reconnects).length).toBeGreaterThan(0);
  // A backup's own workspace may still work there; one moved away is held.
  expect([elsewhere.stopOldSide, here.stopOldSide]).toEqual([true, false]);
  // With another workspace beside it, an app of the file is given nothing.
  expect(accepted(await reviewed(archive, { address, alone: false })).signInAgain.apps.listed).toEqual(apps);
});

test("on an install that holds nothing else, whoever comes without a sign-in and the file's pending invitations are in the review's invitations, as the load invites them", async () => {
  await confirmed(context);
  const people = setup().people;
  const zoe = { ...people[1]!, id: "p3", email: "zoe@example.com", name: "Zoe", role: "member" as const, organizationRole: "member" as const, archived: null };
  await upload(context, await sealed(await withHistory({ people: [...people, zoe] })));
  const { accounts } = accepted(await review(context));
  expect(accounts).toMatchObject({ rule: "alone", invitations: { listed: [zoe.email, ...setup().invitations.map((i) => i.email)], more: 0 } });
});

test("what this install holds decides the accounts, never the file: complete ones when it is alone, else invitations by address and what is private held", async () => {
  await confirmed(context);
  const people = setup().people;
  const zoe = { ...people[1]!, id: "p3", email: "zoe@example.com", name: "Zoe", role: "member" as const, organizationRole: "member" as const, archived: null };
  // With a sign-in of hers: without one, she would be invited as anywhere else.
  const signIns = [...history().accounts, { ...history().accounts[0]!, id: "ac9", personId: "p3" }];
  await upload(context, await sealed(await withHistory({ people: [...people, zoe], accounts: signIns })));
  const here = [...people, zoe].filter((p) => p.archived === null && (p.role !== null || p.organizationRole !== null) && p.organizationRole !== "owner");
  const accounts = async () => accepted(await review(context)).accounts;
  expect(here.map((p) => p.email)).toContain(zoe.email);
  const pending = setup().invitations.map((i) => i.email);
  expect(await accounts()).toEqual({ rule: "alone", accounts: here.length, invitations: { listed: pending, more: 0 } });
  const { jobs, privateMemories, ownPages } = history();
  const others = (id: string | null) => id !== null && id !== people.find((p) => p.organizationRole === "owner")!.id;
  const invited = {
    rule: "shared",
    invitations: { listed: [...here.filter((p) => p.role !== null).map((p) => p.email), ...pending], more: 0 },
    held: {
      conversations: jobs.filter((j) => j.conversationId === j.id && j.sharedAt === null && others(j.ownerId)).length,
      memories: privateMemories.filter((m) => others(m.personId)).length,
      pages: ownPages.filter((p) => others(p.ownerId)).length,
    },
  };
  expect(invited.held.conversations + invited.held.memories + invited.held.pages).toBeGreaterThan(0);
  // An install several organizations share, though it holds one workspace now.
  onTestFinished(() => setTenancy(context.db, shared));
  setTenancy(context.db, { ...shared, severalOrganizations: true });
  expect(await accounts()).toEqual(invited);
  setTenancy(context.db, shared);
  // Another organization's workspace, which this owner sees nothing of.
  await context.db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  onTestFinished(() => context.db.execute(sql`alter table workspaces enable trigger workspaces_limit`).then(() => {}));
  await context.db.insert(db.organizations).values({ id: "org_other", name: "Other" });
  await context.db.insert(db.workspaces).values({ id: "ws_other", name: "Other", organizationId: "org_other" });
  expect(await accounts()).toEqual(invited);
});

test("on an install that holds another workspace no address of the file is looked for, but who loads it is one person whatever address it gives them", async () => {
  const archive = await withHistory({ people: setup().people.map((p) => (p.id === "p2" ? { ...p, role: "member" as const, archived: null } : p)) });
  const asked: string[][] = [];
  const accountsOf = async (emails: string[]) => (asked.push(emails), new Map<string, string>());
  const shared = accepted(await reviewed(archive, { alone: false, accountsOf }));
  const pending = setup().invitations.map((i) => i.email);
  expect(shared.accounts).toMatchObject({ rule: "shared", invitations: { listed: ["bob@example.com", ...pending], more: 0 } });
  const own = accepted(await reviewed(archive, { alone: false, accountsOf, ownerEmail: "bob@example.com" }));
  expect(own.accounts).toEqual({ rule: "shared", invitations: { listed: pending, more: 0 }, held: { conversations: 0, memories: 0, pages: 0 } });
  expect(asked).toEqual([]);
  await reviewed(archive, { alone: true, accountsOf });
  expect(asked).toEqual([["bob@example.com"]]);
});

test("parts of several uploads that arrive together pass the ceiling no more than one after the other, and a part not kept gives its room back", async () => {
  await secondWorkspace(context);
  await personContext(context, "mia", "member");
  const at = { db: context.db, files: context.files, dir: context.exportsDir };
  const into = { organizationId: context.organizationId, workspaceId: context.workspaceId, ownerId: context.ownerId };
  const age = Buffer.concat([Buffer.from("age-encryption.org/v1\n"), Buffer.alloc(78)]);
  const limits = { staged: 250, leftFree: 0 };
  // Three uploads: two workspaces' and another person's.
  const uploads = [into, { ...into, workspaceId: "ws_b" }, { ...into, ownerId: "mia" }];
  const together = await Promise.allSettled(uploads.map((upload) => stagePart(at, upload, 0, age, limits)));
  expect(together.map((t) => t.status).toSorted()).toEqual(["fulfilled", "fulfilled", "rejected"]);
  expect(together.find((t) => t.status === "rejected")).toMatchObject({ reason: { say: { key: "import.noRoom" } } });
  expect(await roomFor(at, 0, limits)).toBe(50);
  const failed = uploads[together.findIndex((t) => t.status === "rejected")]!;
  vi.spyOn(context.files, "put").mockRejectedValueOnce(new Error("the store is down"));
  await expect(stagePart(at, failed, 0, age.subarray(0, 50), limits)).rejects.toThrow("the store is down");
  expect(await roomFor(at, 0, limits)).toBe(50);
  expect(await stagePart(at, failed, 0, age.subarray(0, 50), limits)).toBe(50);
});

test("uploads take no more of the disk than their ceiling and what must stay free, together, and each waits a day at most for its next part", async () => {
  await secondWorkspace(context);
  const at = { db: context.db, files: context.files, dir: context.exportsDir };
  const into = { organizationId: context.organizationId, workspaceId: context.workspaceId, ownerId: context.ownerId };
  const other = { ...into, workspaceId: "ws_b" };
  const age = Buffer.concat([Buffer.from("age-encryption.org/v1\n"), Buffer.alloc(78)]);
  const limits = { staged: 250, leftFree: 0 };
  expect(await stagePart(at, into, 0, age, limits)).toBe(100);
  expect(await stagePart(at, other, 0, age, limits)).toBe(100);
  expect(await roomFor(at, 100, limits)).toBe(50);
  await expect(stagePart(at, into, 100, age, limits)).rejects.toMatchObject({ say: { key: "import.noRoom" } });
  expect(await receivedOf(at.db, into)).toBe(100);
  expect(await stagePart(at, into, 100, age.subarray(0, 50), limits)).toBe(150);
  // A disk too full, as a part comes or as the file is read.
  const full = { staged: 2 ** 50, leftFree: 2 ** 60 };
  expect(await roomFor(at, 100, full)).toBe(0);
  await expect(stagePart(at, other, 100, age, full)).rejects.toMatchObject({ say: { key: "import.noRoom" } });
  const staged = await stagedArchive(at, into, full);
  await expect(all(staged!.bytes)).rejects.toMatchObject({ say: { key: "import.noRoom" } });
  // Two at once at one place: one is taken, and the other leaves nothing in the store.
  const twice = await Promise.allSettled([stagePart(at, other, 100, age.subarray(0, 10)), stagePart(at, other, 100, age.subarray(0, 10))]);
  expect(twice.map((t) => t.status).toSorted()).toEqual(["fulfilled", "rejected"]);
  expect(await receivedOf(at.db, other)).toBe(110);
  expect(await stored()).toHaveLength(4);
  // The attachments' sweep, which deletes a file without a row, leaves what waits.
  const now = new Date();
  await sweepAttachments(at.db, at.files, new Date(now.getTime() + 3 * 24 * 3600_000));
  expect(await stored()).toHaveLength(4);
  // What a process reads is what every one of them sent, in its order.
  expect(Buffer.concat(await all((await stagedArchive(at, into))!.bytes))).toEqual(Buffer.concat([age, age.subarray(0, 50)]));

  expect(await sweepImports(at, now)).toEqual({ removed: 0 });
  const old = (startsAt: number) =>
    at.db
      .update(db.importParts)
      .set({ createdAt: new Date(now.getTime() - 25 * 3600_000) })
      .where(and(eq(db.importParts.workspaceId, into.workspaceId), eq(db.importParts.startsAt, startsAt)));
  // Its last part is what counts.
  await old(0);
  expect(await sweepImports(at, now)).toEqual({ removed: 0 });
  await old(100);
  expect(await sweepImports(at, now)).toEqual({ removed: 2 });
  expect([await receivedOf(at.db, into), await receivedOf(at.db, other)]).toEqual([0, 110]);
  await discard(at, other);
  expect(await stored()).toEqual([]);
});

test("a review whose asker is gone ends, leaves nothing on the disk, and the next one starts", async () => {
  await confirmed(context);
  const bytes = await sealed(await withHistory());
  await upload(context, bytes);
  const gone = new AbortController();
  const asked = await call(router.organization.importReview, { workspaceId: context.workspaceId, passphrase: PASSPHRASE }, { context, signal: gone.signal });
  // One export, check or review at a time: a passphrase takes 256 MiB.
  await expect(review(context)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "export.underWay" } });
  gone.abort();
  await expect(all(asked)).rejects.toThrow();
  expect(await readdir(context.exportsDir)).toEqual([]);
  expect((await review(context)).ok).toBe(true);
});
