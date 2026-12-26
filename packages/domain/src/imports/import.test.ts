import { mkdtemp, readdir, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { eq, getTableName, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { beforeEach, expect, onTestFinished, test } from "vitest";
import type { MemoryArchive } from "../archive/entries.ts";
import { moveKey, sealArchive } from "../archive/envelope.ts";
import { KINDS, MANIFEST } from "../archive/format.ts";
import { history, MARK, setup, withHistory } from "../archive/test-fixture.ts";
import { all, decode, editManifest, forgeRecord } from "../archive/test-support.ts";
import { closeDb, openDb } from "../db/client.ts";
import * as db from "../db/schema.ts";
import { setTenancy, shared } from "../db/scope.ts";
import { startExport } from "../exports/start.ts";
import { newId } from "../ids.ts";
import { english, type Message, rendered } from "../messages/index.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { ownerContext, personContext, setHeld } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { type ImportReview, type Receiving, reviewArchive } from "./review.ts";
import { addPart, discard, MAX_PART_BYTES, receivedOf, roomFor, stagedArchive, sweepImports } from "./staged.ts";

const PASSPHRASE = "a passphrase of the owner's";
type Owner = Awaited<ReturnType<typeof setUp>>;

async function folder(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `${name}-`));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function setUp() {
  const owner = await ownerContext();
  const headers = new Headers({ cookie: owner.headers.get("cookie")!, [ORGANIZATION_HEADER]: owner.organizationId, [WORKSPACE_HEADER]: owner.workspaceId });
  return { ...owner, headers, exportsDir: await folder("import-spool"), importsDir: await folder("import-staged") };
}
let context: Owner;
beforeEach(async () => {
  context = await setUp();
});

/** An archive held in memory as one encrypted file. */
async function sealed(archive: MemoryArchive, lock: Parameters<typeof sealArchive>[0] = { passphrase: PASSPHRASE }): Promise<Buffer> {
  const dir = await folder("import-seal");
  return Buffer.concat(
    await all(
      sealArchive(lock, dir, async (out) => {
        for (const [name, bytes] of archive.bytes) await out.add(name, bytes);
      }),
    ),
  );
}
const confirmed = (at: Owner = context) => call(router.organization.confirm, { password: "correct horse battery" }, { context: at });
const send = (offset: number, bytes: Uint8Array, at: Owner = context) =>
  call(router.organization.importPart, { workspaceId: at.workspaceId, offset, part: new File([new Uint8Array(bytes)], "part") }, { context: at });
const status = (at: Owner = context) => call(router.organization.importStatus, { workspaceId: at.workspaceId }, { context: at });
async function upload(bytes: Uint8Array, at: Owner = context) {
  for (let offset = 0; offset < bytes.length; offset += MAX_PART_BYTES) await send(offset, bytes.subarray(offset, offset + MAX_PART_BYTES), at);
}
async function review(at: Owner = context, passphrase = PASSPHRASE): Promise<ImportReview> {
  const [answer] = await all(await call(router.organization.importReview, { workspaceId: at.workspaceId, passphrase }, { context: at }));
  return answer!;
}
const accepted = (found: ImportReview) => {
  if (!found.ok) throw new Error(JSON.stringify(found.refused));
  return found;
};

/** Every row of the database but the session's own, as one text for each table. */
async function everything(at: Owner): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const table of Object.values(db)) {
    if (!is(table, PgTable) || ["session", "verification"].includes(getTableName(table))) continue;
    const { rows } = (await at.db.execute(sql`select coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as held from ${table} t`)) as unknown as {
      rows: { held: string }[];
    };
    found[getTableName(table)] = rows[0]!.held;
  }
  return found;
}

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
  await confirmed();
  const archive = await withHistory();
  const bytes = await sealed(archive);
  const before = await everything(context);
  const part = Math.ceil(bytes.length / 4);
  expect(await status()).toMatchObject({ received: 0, part: MAX_PART_BYTES });
  await send(0, bytes.subarray(0, part));
  // The answer to the second part was lost: sent again, it is refused and says where to go on.
  await send(part, bytes.subarray(part, 2 * part));
  await expect(send(part, bytes.subarray(part, 2 * part))).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "import.offset", values: { received: 2 * part } },
  });
  await expect(send(3 * part, bytes.subarray(3 * part))).rejects.toMatchObject({ code: "CONFLICT" });
  const { received } = await status();
  expect(received).toBe(2 * part);
  // From there, in parts of another size.
  await send(received, bytes.subarray(received));
  expect((await status()).received).toBe(bytes.length);

  const found = accepted(await review());
  expect(found.counts).toEqual(await fixtureCounts(archive));
  expect(found).toMatchObject({ target: "empty", from: { workspace: expect.any(String) as string, purpose: "backup" }, repairs: { listed: [], more: 0 } });
  expect(await everything(context)).toEqual(before);
  expect(await readdir(context.exportsDir)).toEqual([]);
  if (process.env.SHOW_REVIEW) console.info(JSON.stringify(found, null, 1));
  // It waits to be loaded, until it is discarded.
  expect((await status()).received).toBe(bytes.length);
  await call(router.organization.importDiscard, { workspaceId: context.workspaceId }, { context });
  expect((await status()).received).toBe(0);
  await expect(review()).rejects.toMatchObject({ code: "NOT_FOUND", data: { key: "import.nothing" } });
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

test("a workspace's own export comes back to the workspace it was moved from, and to no other that holds something", async () => {
  await fill();
  await confirmed();
  const backup = await exported("backup");
  await expect(send(0, backup)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "import.notEmpty" } });
  const bytes = await exported("move");
  const before = await everything(context);
  await upload(bytes);
  const found = accepted(await review());
  expect(found).toMatchObject({
    ...{ target: "moved", from: { workspace: "Main workspace", address: "https://dispand.test", purpose: "move" } },
    counts: { people: 2, tables: 1, fields: 2, rows: 2000, agents: 1, harnesses: 1, privateMemories: 1, secrets: 1 },
    ...{ accounts: { rule: "alone", accounts: 1 }, signInAgain: { tools: { listed: [], more: 0 }, apps: { listed: [], more: 0 } } },
  });
  expect(await everything(context)).toEqual(before);
  // Released, it goes on by itself: nothing takes its place.
  await setHeld(context, false);
  await expect(review()).rejects.toMatchObject({ data: { key: "import.notEmpty" } });
  // Held for another reason than a move, neither.
  await setHeld(context, true);
  await expect(review()).rejects.toMatchObject({ data: { key: "workspace.held" } });
});

test("only the organization's owner uploads or reviews a file, confirmed again: not a manager, a member or a Job, nor for another's workspace", async () => {
  const { workspaceId } = context;
  const bytes = await sealed(await withHistory());
  await expect(send(0, bytes)).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "export.notConfirmed" } });
  await expect(review()).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "export.notConfirmed" } });
  const as = async (id: string, role: "manager" | "member") => ({ ...context, headers: naming((await personContext(context, id, role)).headers) });
  const naming = (headers: Headers) =>
    new Headers({ cookie: headers.get("cookie")!, [ORGANIZATION_HEADER]: context.organizationId, [WORKSPACE_HEADER]: workspaceId });
  const job = { ...context, job: { runId: "run_none", ownerId: context.ownerId, workspaceId, agentId: "agent_none" } };
  await confirmed();
  const asked = (at: Owner, id: string): (() => Promise<unknown>)[] => [
    () => send(0, bytes, { ...at, workspaceId: id }),
    () => status({ ...at, workspaceId: id }),
    () => review({ ...at, workspaceId: id }),
    () => call(router.organization.importDiscard, { workspaceId: id }, { context: at }),
  ];
  for (const who of [await as("max", "manager"), await as("mia", "member"), job as Owner])
    for (const ask of asked(who, workspaceId)) await expect(ask()).rejects.toMatchObject({ code: "NOT_FOUND" });
  for (const id of ["ws_other", "../../etc"]) for (const ask of asked(context, id)) await expect(ask()).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await readdir(context.importsDir)).toEqual([]);
  const mine = ["organization.importStatus", "organization.importPart", "organization.importDiscard", "organization.importReview"];
  expect(ALL_TOOLS.filter((t) => t.path && mine.includes(t.path))).toEqual([]);
  // An upload may last longer than its confirmation; what reads the file asks for another.
  await send(0, bytes.subarray(0, 1000));
  await context.db.delete(db.verification);
  await send(1000, bytes.subarray(1000));
  await expect(review()).rejects.toMatchObject({ data: { key: "export.notConfirmed" } });
});

test("while a file waits and is reviewed, nothing plain reaches the disk, and only the file stays there", async () => {
  await fill();
  await confirmed();
  const bytes = await exported("move");
  await upload(bytes);
  let seen = 0;
  const look = async () => {
    for (const dir of [context.importsDir, context.exportsDir])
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
  const reviewing = review().finally(() => (over = true));
  while (!over) await look();
  expect((await reviewing).ok).toBe(true);
  expect(seen).toBeGreaterThan(0);
  expect(await readdir(context.exportsDir)).toEqual([]);
  const [upload_] = (await readdir(context.importsDir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile());
  expect(Buffer.compare(await readFile(join(upload_!.parentPath, upload_!.name)), bytes)).toBe(0);
  // A file that isn't encrypted is refused before a byte of it is written.
  await call(router.organization.importDiscard, { workspaceId: context.workspaceId }, { context });
  await expect(send(0, Buffer.from(`{"plain":"${MARK}"}`))).rejects.toMatchObject({ data: { key: "archive.notArchive" } });
  expect(await readdir(context.importsDir)).toEqual([]);
});

/** What this install says of itself where nothing else is asked for. */
const HERE: Receiving = {
  into: { organizationId: "org_here", workspaceId: "ws_here", ownerId: "user_here" },
  ...{ target: "empty", alone: true, adoptsPushKeys: true, address: "https://here.test", filesLeft: null },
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
  editManifest(newer, (m) => (m.format = 2));
  const [problem, ...others] = await refused(newer);
  expect([problem, others]).toEqual([{ key: "archive.newer", values: { format: 2, known: 1 } }, []]);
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

test("a wrong passphrase, and a file over what the organization may keep, are refused by the procedure as its answer", async () => {
  await confirmed();
  await upload(await sealed(await withHistory()));
  expect(await review(context, "another passphrase")).toEqual({ ok: false, refused: [{ key: "archive.wrongPassphrase" }] });
  await context.db.update(db.organizations).set({ filesQuotaBytes: 10 }).where(eq(db.organizations.id, context.organizationId));
  expect(await review()).toEqual({ ok: false, refused: [{ key: "import.filesLimit", values: { files: 1, left: 0 } }] });
  // Neither keeps the next one out.
  await context.db.update(db.organizations).set({ filesQuotaBytes: null }).where(eq(db.organizations.id, context.organizationId));
  expect((await review()).ok).toBe(true);
});

test("each repair is listed: a browser whose notifications this install can't go on with, for want of the key pair or as several organizations share it", async () => {
  const { pushSubscriptions } = history();
  const again = { listed: pushSubscriptions.map(({ id }) => ({ key: "archive.repair.notifications", values: { item: id } })), more: 0 };
  expect(again.listed.length).toBeGreaterThan(0);
  const whole = await withHistory();
  expect(accepted(await reviewed(whole))).toMatchObject({ repairs: { listed: [], more: 0 }, turnNotificationsOn: 0 });
  for (const found of [
    await reviewed(whole, { adoptsPushKeys: false }),
    await reviewed(await withHistory({ pushKeys: [] })),
    await reviewed(await withHistory({ pushKeys: [] }), { adoptsPushKeys: false }),
  ])
    expect(accepted(found)).toMatchObject({ repairs: again, turnNotificationsOn: pushSubscriptions.length });
});

test("at another address, tools signed in by OAuth, apps and runners are said; at the same one, they go on", async () => {
  const archive = await withHistory();
  const { address } = JSON.parse(decode(archive.bytes.get(MANIFEST))) as { address: string };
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
});

test("what this install holds decides the accounts, never the file: complete ones when it is alone, else invitations by address and what is private held", async () => {
  await confirmed();
  const people = setup().people;
  const zoe = { ...people[1]!, id: "p3", email: "zoe@example.com", name: "Zoe", role: "member" as const, organizationRole: "member" as const, archived: null };
  await upload(await sealed(await withHistory({ people: [...people, zoe] })));
  const here = [...people, zoe].filter((p) => p.archived === null && (p.role !== null || p.organizationRole !== null) && p.organizationRole !== "owner");
  const accounts = async () => accepted(await review()).accounts;
  expect(here.map((p) => p.email)).toContain(zoe.email);
  expect(await accounts()).toEqual({ rule: "alone", accounts: here.length });
  const { jobs, privateMemories, ownPages } = history();
  const others = (id: string | null) => id !== null && id !== people.find((p) => p.organizationRole === "owner")!.id;
  const invited = {
    rule: "shared",
    invitations: { listed: here.map((p) => p.email), more: 0 },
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
  await context.db.insert(db.organizations).values({ id: "org_other", name: "Other" });
  await context.db.insert(db.workspaces).values({ id: "ws_other", name: "Other", organizationId: "org_other" });
  expect(await accounts()).toEqual(invited);
});

test("uploads take no more of the disk than their ceiling and what must stay free, together, and each waits a day at most for its next part", async () => {
  const dir = await folder("import-room");
  const into = HERE.into;
  const other = { ...into, workspaceId: "ws_b" };
  const age = Buffer.concat([Buffer.from("age-encryption.org/v1\n"), Buffer.alloc(78)]);
  const limits = { staged: 250, leftFree: 0 };
  expect(await addPart(dir, into, 0, age, limits)).toBe(100);
  expect(await addPart(dir, other, 0, age, limits)).toBe(100);
  expect(await roomFor(dir, 100, limits)).toBe(50);
  await expect(addPart(dir, into, 100, age, limits)).rejects.toMatchObject({ say: { key: "import.noRoom" } });
  expect(await receivedOf(dir, into)).toBe(100);
  expect(await addPart(dir, into, 100, age.subarray(0, 50), limits)).toBe(150);
  // A disk too full, as a part comes or as the file is read.
  const full = { staged: 2 ** 50, leftFree: 2 ** 60 };
  expect(await roomFor(dir, 100, full)).toBe(0);
  await expect(addPart(dir, other, 100, age, full)).rejects.toMatchObject({ say: { key: "import.noRoom" } });
  const staged = await stagedArchive(dir, into, full);
  await expect(all(staged!.bytes)).rejects.toMatchObject({ say: { key: "import.noRoom" } });
  // Two at once at one place: one is taken.
  const twice = await Promise.allSettled([addPart(dir, other, 100, age.subarray(0, 10)), addPart(dir, other, 100, age.subarray(0, 10))]);
  expect(twice.map((t) => t.status).toSorted()).toEqual(["fulfilled", "rejected"]);
  expect(await receivedOf(dir, other)).toBe(110);
  for (const name of await readdir(dir)) {
    expect(name).toMatch(/^[0-9a-f]{64}$/);
    expect((await stat(join(dir, name, "archive.age"))).mode & 0o777).toBe(0o600);
  }

  const now = new Date();
  expect(await sweepImports(dir, now)).toEqual({ removed: 0 });
  const [first] = await readdir(dir);
  const yesterday = new Date(now.getTime() - 25 * 3600_000);
  await utimes(join(dir, first!, "archive.age"), yesterday, yesterday);
  expect(await sweepImports(dir, now)).toEqual({ removed: 1 });
  expect(await readdir(dir)).not.toContain(first);
  expect(await sweepImports(join(dir, "none"), now)).toEqual({ removed: 0 });
  await discard(dir, into);
  await discard(dir, other);
  expect(await readdir(dir)).toEqual([]);
});

test("a review whose asker is gone ends, leaves nothing on the disk, and the next one starts", async () => {
  await confirmed();
  const bytes = await sealed(await withHistory());
  await upload(bytes);
  const gone = new AbortController();
  const asked = await call(router.organization.importReview, { workspaceId: context.workspaceId, passphrase: PASSPHRASE }, { context, signal: gone.signal });
  // One export, check or review at a time: a passphrase takes 256 MiB.
  await expect(review()).rejects.toMatchObject({ code: "CONFLICT", data: { key: "export.underWay" } });
  gone.abort();
  await expect(all(asked)).rejects.toThrow();
  expect(await readdir(context.exportsDir)).toEqual([]);
  expect((await review()).ok).toBe(true);
});

// A login of PostgreSQL's: PGlite has one.
test.skipIf(!onPostgres)("a database login without the right to create temporary tables reviews a file", async () => {
  const [{ name } = { name: "" }] = ((await context.db.execute(sql`select current_database() as name`)) as unknown as { rows: { name: string }[] }).rows;
  const role = `import_${name}`;
  const run = (text: string) => context.db.execute(sql.raw(text));
  const drop = async () => {
    await run(`grant temporary on database "${name}" to public`);
    await run(`do $$ begin if exists (select 1 from pg_roles where rolname = '${role}') then drop owned by "${role}"; drop role "${role}"; end if; end $$`);
  };
  await drop();
  await run(`create role "${role}" login password 'app'`);
  await run(`revoke temporary on database "${name}" from public`);
  await run(`grant select, insert, update, delete on all tables in schema public to "${role}"`);
  await run(`grant usage on all sequences in schema public to "${role}"`);
  const url = Object.assign(new URL(process.env.DISPAND_TEST_DATABASE_URL!), { pathname: `/${name}`, username: role, password: "app" });
  const login = await openDb(url.toString());
  onTestFinished(async () => {
    await closeDb(login);
    await drop();
  });
  await expect(login.execute(sql`create temporary table none (id text)`)).rejects.toThrow();
  await confirmed();
  const at = { ...context, db: login, authDb: login };
  await upload(await sealed(await withHistory()), at);
  expect(accepted(await review(at)).counts).toMatchObject({ people: setup().people.length });
});
