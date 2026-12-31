// @module-tag long-running
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { symmetricEncrypt } from "better-auth/crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { openArchive } from "../archive/envelope.ts";
import { readArchive } from "../archive/read.ts";
import { planArchive } from "../archive/write.ts";
import { all } from "../archive/test-support.ts";
import { closeDb, createDb, openDb } from "../db/client.ts";
import { TOOL_RESTARTED } from "../engine/errors.ts";
import * as db from "../db/schema.ts";
import { ALL_TOOLS } from "../platform/call.ts";
import { currentScope, inScope, setTenancy, shared } from "../db/scope.ts";
import { newId } from "../ids.ts";
import { vapidKeys } from "../push/keys.ts";
import { createSecretBox } from "../secrets.ts";
import { router } from "../rpc/router.ts";
import { ORGANIZATION_HEADER, WORKSPACE_HEADER } from "../workspace/authorize.ts";
import { contained, jobIdentity, launchedStep, ownerContext, personContext, setHeld } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import type { WorkflowDef } from "../workflows/model.ts";
import { MAX_WAITING_DELIVERIES, receiveDelivery, replayDeliveries } from "../triggers/webhooks.ts";
import { markHeld } from "../workspace/hold.ts";
import { listSessions, openSession } from "../workspace/open-sessions.ts";
import { setUp as anotherInstall, review as loadReview, run as loadRun, upload } from "../imports/test-support.ts";
import { exported } from "../imports/test-support-compare.ts";
import { fileName, startExport } from "./start.ts";
import { type Exported, withWorkspace as readWorkspace } from "./workspace.ts";

const PASSPHRASE = "a passphrase of the owner's";
const MARK = "MARKER-do-not-tell";
/** What the banner says of the automations hold, while there is none. */
const AUTOMATIONS_ON = { automationsHeldAt: null, automationsHeldBy: null, waiting: null };
type Owner = Awaited<ReturnType<typeof setUp>>;
/** The workspace read in its owner's scope, as the product reads it. */
const withWorkspace = <T>(from: Exported, work: Parameters<typeof readWorkspace<T>>[1]) =>
  inScope({ userId: from.ownerId, organizationId: from.organizationId, workspaceId: from.workspaceId }, () => readWorkspace(from, work));

/** The person's requests, naming the owner's organization and workspace. */
const naming = <C extends { headers: Headers }>(context: C, owner: { organizationId: string; workspaceId: string }): C => ({
  ...context,
  headers: new Headers({ cookie: context.headers.get("cookie")!, [ORGANIZATION_HEADER]: owner.organizationId, [WORKSPACE_HEADER]: owner.workspaceId }),
});

/** A workspace with a model's key, a table with a row and a file, and a member's private memory. */
async function setUp() {
  const exportsDir = await mkdtemp(join(tmpdir(), "export-test-"));
  onTestFinished(() => rm(exportsDir, { recursive: true, force: true }));
  const owner = await ownerContext();
  const context = { ...naming(owner, owner), exportsDir };
  const harness = await call(
    router.harnesses.create,
    { type: "cloud", name: "Claude", kind: "anthropic", model: "some-model", systemPrompt: "", apiKey: `${MARK}-key` },
    { context },
  );
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: `${MARK}-prompt` }, { context });
  const member = naming(await personContext(owner, "mia", "member"), owner);
  await context.db.insert(db.memories).values({
    ...{ id: newId("mem"), workspaceId: context.workspaceId, ownerId: "mia", personId: "mia", agentId: agent.id, scope: "person", path: "likes.md" },
    ...{ name: "Likes", description: "What Mia likes", type: "reference", body: `${MARK}-private`, author: { type: "user" }, revision: 1 },
  });
  const table = await call(router.tables.create, { name: "Deals" }, { context });
  const field = await call(router.fields.create, { tableId: table.id, name: "Stage", type: "text" }, { context });
  await call(router.rows.create, { tableId: table.id, values: { [field.id]: `${MARK}-cell` } }, { context });
  return { ...context, member, agentId: agent.id, tableId: table.id, fieldId: field.id };
}

/** Rows enough that the tar and its encryption take several pieces. */
const fill = (context: Owner) =>
  context.db
    .insert(db.rows)
    .values(Array.from({ length: 3000 }, (_, i) => ({ id: newId("row"), tableId: context.tableId, values: { [context.fieldId]: `${MARK}-${i}` } })));
const confirmed = (context: Owner) => call(router.organization.confirm, { password: "correct horse battery" }, { context });
const start = (context: Owner, purpose: "move" | "backup" = "backup", passphrase = PASSPHRASE) =>
  call(startExport, { workspaceId: context.workspaceId, purpose, passphrase }, { context });
/** What the dialog's check says: a stream of one answer. */
const planOf = async (context: Owner) => {
  const [plan] = await all(await call(router.organization.exportPlan, { workspaceId: context.workspaceId }, { context }));
  return plan!;
};
const bytesOf = async (body: ReadableStream<Uint8Array>) => Buffer.concat(await all(body as AsyncIterable<Uint8Array>));
async function opened(bytes: Uint8Array, passphrase = PASSPHRASE) {
  const dir = await mkdtemp(join(tmpdir(), "export-read-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const archive = await openArchive(
    (async function* () {
      yield bytes;
    })(),
    { passphrase },
    dir,
    1e9,
  );
  return readArchive(archive);
}
const auditOf = ({ db: at, workspaceId }: Owner, action: "workspace.exported" | "workspace.held" | "workspace.released") =>
  at
    .select()
    .from(db.audit)
    .where(and(eq(db.audit.workspaceId, workspaceId), eq(db.audit.action, action)))
    .orderBy(desc(db.audit.at));

let context: Owner;
beforeEach(async () => {
  context = await setUp();
});

test("an exported workspace opens with its passphrase alone, and holds its secrets nowhere in clear", async () => {
  await confirmed(context);
  const { name, body } = await start(context);
  expect(name).toMatch(/^main-workspace-\d{4}-\d\d-\d\d\.dispand$/);
  const bytes = await bytesOf(body);
  expect(bytes.includes(MARK)).toBe(false);
  expect(bytes.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
  const read = await opened(bytes);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect(read.model).toMatchObject({ workspace: "Main workspace", address: "https://dispand.test", purpose: "backup" });
  expect((await all(read.model.secrets)).map((s) => s.value)).toContain(`${MARK}-key`);
  expect((await all(read.model.privateMemories)).map((m) => m.body)).toEqual([`${MARK}-private`]);
  expect((await all(read.model.accounts)).length).toBe(2);
  expect(await opened(bytes, "another passphrase")).toMatchObject({ ok: false, problems: [{ key: "archive.wrongPassphrase" }] });
});

test("a person's two-factor goes opened with their password's account, inside the sealed file alone", async () => {
  const key = (await context.auth.$context).secretConfig;
  const [secret, backupCodes] = [`${MARK}-totp`, `${MARK}-codes`];
  await context.db.insert(db.twoFactor).values({
    ...{ id: "tf_ada", userId: context.ownerId, verified: true },
    ...{ secret: await symmetricEncrypt({ key, data: secret }), backupCodes: await symmetricEncrypt({ key, data: backupCodes }) },
  });
  await confirmed(context);
  const bytes = await bytesOf((await start(context)).body);
  expect(bytes.includes(MARK)).toBe(false);
  const read = await opened(bytes);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const accounts = (await all(read.model.accounts)).filter((a) => a.personId === "p1");
  expect(accounts.map((a) => [a.providerId, a.twoFactor])).toContainEqual(["credential", { secret, backupCodes, verified: true }]);
  expect(accounts.filter((a) => a.providerId !== "credential").every((a) => a.twoFactor === null)).toBe(true);
});

test("someone else who also belongs to another organization goes as one who never had a sign-in; who is only here, and the owner, keep theirs", async () => {
  const key = (await context.auth.$context).secretConfig;
  const { ownerId } = context;
  await personContext(context, "max", "member");
  for (const userId of [ownerId, "mia", "max"])
    await context.db.insert(db.twoFactor).values({
      ...{ id: `tf_${userId}`, userId, verified: true },
      ...{ secret: await symmetricEncrypt({ key, data: `${MARK}-${userId}` }), backupCodes: await symmetricEncrypt({ key, data: `${MARK}-codes` }) },
    });
  await context.db.insert(db.organizations).values({ id: "org_other" });
  await context.db.insert(db.organizationMembers).values(["mia", ownerId].map((userId) => ({ organizationId: "org_other", userId, role: "member" as const })));
  await confirmed(context);
  const archived = async () => {
    const read = await opened(await bytesOf((await start(context)).body));
    if (!read.ok) throw new Error(JSON.stringify(read.problems));
    return { kinds: Object.keys(read.model).sort(), people: await all(read.model.people), accounts: await all(read.model.accounts) };
  };
  expect((await planOf(context)).signUpAgain).toBe(1);
  const elsewhere = await archived();
  const idOf = (name: string) => elsewhere.people.find((p) => p.email === `${name}@example.com`)!.id;
  const signsIn = (personId: string) => elsewhere.accounts.filter((a) => a.personId === personId).map((a) => a.twoFactor?.secret ?? null);
  expect([signsIn(idOf("ada")), signsIn(idOf("max")), signsIn(idOf("mia"))]).toEqual([[`${MARK}-${ownerId}`], [`${MARK}-max`], []]);
  // The same file as when she had no sign-in at all: nothing says why.
  await context.db.delete(db.organizationMembers).where(and(eq(db.organizationMembers.organizationId, "org_other"), eq(db.organizationMembers.userId, "mia")));
  await context.db.delete(db.twoFactor).where(eq(db.twoFactor.userId, "mia"));
  await context.db.delete(db.account).where(eq(db.account.userId, "mia"));
  expect((await planOf(context)).signUpAgain).toBe(0);
  expect(await archived()).toEqual(elsewhere);
});

test("a copy from an install several organizations share carries only its owner's own sign-ins; one whose install holds its organization alone, everyone's", async () => {
  const key = (await context.auth.$context).secretConfig;
  const { ownerId } = context;
  for (const userId of [ownerId, "mia"])
    await context.db.insert(db.twoFactor).values({
      ...{ id: `tf_${userId}`, userId, verified: true },
      ...{
        secret: await symmetricEncrypt({ key, data: `${MARK}-totp-${userId}` }),
        backupCodes: await symmetricEncrypt({ key, data: `${MARK}-codes-${userId}` }),
      },
    });
  const [hash] = await context.db.select({ password: db.account.password }).from(db.account).where(eq(db.account.userId, "mia"));
  onTestFinished(() => setTenancy(context.db, shared));
  await confirmed(context);
  for (const severalOrganizations of [false, true]) {
    setTenancy(context.db, { ...shared, severalOrganizations });
    expect((await planOf(context)).signUpAgain).toBe(severalOrganizations ? 1 : 0);
    const bytes = await bytesOf((await start(context)).body);
    expect(bytes.includes(MARK)).toBe(false);
    const read = await opened(bytes);
    if (!read.ok) throw new Error(JSON.stringify(read.problems));
    // What the download holds, opened, and the same workspace's archive in plain bytes, before encryption.
    const held = await Promise.all(
      Object.values(read.model).map(async (v) => (v && typeof v === "object" && Symbol.asyncIterator in v ? all(v as AsyncIterable<unknown>) : v)),
    );
    const texts = [JSON.stringify(held), Buffer.concat([...(await exported(context as never)).bytes.values()]).toString()];
    const people = await all(read.model.people);
    const idOf = (name: string) => people.find((p) => p.email === `${name}@example.com`)!.id;
    const accounts = await all(read.model.accounts);
    expect(accounts.filter((a) => a.personId === idOf("ada")).map((a) => a.twoFactor?.secret)).toEqual([`${MARK}-totp-${ownerId}`]);
    expect(accounts.filter((a) => a.personId === idOf("mia")).map((a) => a.twoFactor?.secret)).toEqual(severalOrganizations ? [] : [`${MARK}-totp-mia`]);
    for (const text of texts) {
      for (const secret of [hash!.password!, `${MARK}-totp-mia`, `${MARK}-codes-mia`]) expect(text.includes(secret)).toBe(!severalOrganizations);
      expect(text.includes(`${MARK}-codes-${ownerId}`)).toBe(true);
    }
  }
});

test("a copy from an install several organizations share loads with everyone but its owner invited, in their role", async () => {
  onTestFinished(() => setTenancy(context.db, shared));
  setTenancy(context.db, { ...shared, severalOrganizations: true });
  await confirmed(context);
  const bytes = await bytesOf((await start(context)).body);
  // Loaded where its organization is alone: the test database is the same one, emptied.
  setTenancy(context.db, shared);
  const there = await anotherInstall();
  await confirmed(there as never);
  await upload(there, bytes);
  const reviewed = await loadReview(there);
  if (!reviewed.ok) throw new Error(JSON.stringify(reviewed));
  expect(reviewed.accounts).toMatchObject({ rule: "alone", accounts: 0, invitations: { listed: ["mia@example.com"], more: 0 } });
  const done = await loadRun(there);
  if (!done.ok) throw new Error(JSON.stringify(done));
  expect(done.people.listed).toMatchObject([{ email: "mia@example.com", is: "invited" }]);
  expect(await there.db.select().from(db.user).where(eq(db.user.email, "mia@example.com"))).toEqual([]);
  const invited = await there.db.select().from(db.workspaceInvitations).where(eq(db.workspaceInvitations.workspaceId, there.workspaceId));
  expect(invited).toMatchObject([{ email: "mia@example.com", role: "member" }]);
});

test("an install that row-secures memberships without its own way to read them exports nothing, rather than every sign-in", async () => {
  await personContext(context, "max", "member");
  await confirmed(context);
  await context.db.execute(sql`alter table organization_members enable row level security`);
  onTestFinished(async () => {
    await context.db.execute(sql`alter table organization_members disable row level security`);
  });
  await expect(planOf(context)).rejects.toThrow();
  await expect(start(context).then((answer) => bytesOf(answer.body))).rejects.toThrow();
  const exported = await context.db.select().from(db.audit).where(eq(db.audit.action, "workspace.exported"));
  expect(exported).toEqual([]);
});

test("only the organization's owner exports a workspace or releases it: not a manager, a member or a Job", async () => {
  await confirmed(context);
  const manager = { ...context, ...naming(await personContext(context, "max", "manager"), context) };
  const member = { ...context, ...context.member };
  const job = { ...context, job: { runId: "run_none", ownerId: context.ownerId, workspaceId: context.workspaceId, agentId: context.agentId } };
  const { workspaceId } = context;
  for (const who of [manager, member, job]) {
    await expect(start(who), "export").rejects.toMatchObject({ code: "NOT_FOUND" });
    for (const [procedure, input] of [
      [router.organization.exportPlan, { workspaceId }],
      [router.organization.confirmation, undefined],
      [router.organization.confirm, { password: "max's password" }],
      [router.organization.releaseWorkspace, { workspaceId }],
    ] as const)
      await expect(call(procedure as never, input as never, { context: who as never })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  // Nor is any of it a tool of an agent or a connected app, or on the API.
  const mine = ["organization.exportPlan", "organization.confirmation", "organization.confirm", "organization.releaseWorkspace"];
  expect(ALL_TOOLS.filter((t) => t.path && mine.includes(t.path))).toEqual([]);
  expect(Object.keys(router.organization)).not.toContain("startExport");
  expect(await auditOf(context, "workspace.exported")).toEqual([]);
  // Another organization's owner names it and learns nothing.
  await expect(call(router.organization.exportPlan, { workspaceId: "ws_other" }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("an export and a release each need the owner confirmed in the last five minutes, in the session that asks", async () => {
  const { workspaceId } = context;
  const release = () => call(router.organization.releaseWorkspace, { workspaceId }, { context });
  const refused = async () => {
    for (const act of [() => start(context), release]) await expect(act()).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "export.notConfirmed" } });
  };
  await refused();
  expect(await call(router.organization.confirmation, undefined, { context })).toEqual({ by: "password", confirmed: false });
  await expect(call(router.organization.confirm, { password: "wrong" }, { context })).rejects.toMatchObject({ data: { key: "export.wrongPassword" } });
  await refused();

  await confirmed(context);
  expect(await call(router.organization.confirmation, undefined, { context })).toEqual({ by: "password", confirmed: true });
  await expect(release()).resolves.toEqual({ held: false });
  await bytesOf((await start(context)).body);

  // Another session of the same owner confirmed nothing.
  const signedIn = await context.auth.api.signInEmail({ body: { email: "ada@example.com", password: "correct horse battery" }, returnHeaders: true });
  const cookie = signedIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const headers = new Headers(context.headers);
  headers.set("cookie", cookie);
  await expect(start({ ...context, headers })).rejects.toMatchObject({ data: { key: "export.notConfirmed" } });

  // Five minutes later, no more: just before, still.
  const later = (ms: number) => ({ ...context, now: () => new Date(Date.now() + ms) });
  await expect(call(router.organization.confirmation, undefined, { context: later(4 * 60_000) })).resolves.toMatchObject({ confirmed: true });
  await expect(start(later(5 * 60_000 + 1000))).rejects.toMatchObject({ data: { key: "export.notConfirmed" } });
});

test("someone with no password confirms by signing in again: a session older than five minutes is refused", async () => {
  await context.db.update(db.account).set({ password: null, providerId: "somewhere" }).where(eq(db.account.userId, context.ownerId));
  expect(await call(router.organization.confirmation, undefined, { context })).toEqual({ by: "signIn", confirmed: true });
  await context.db.update(db.session).set({ createdAt: sql`now() - interval '6 minutes'` });
  await expect(start(context)).rejects.toMatchObject({ data: { key: "export.signInAgain" } });
  await expect(confirmed(context)).rejects.toMatchObject({ data: { key: "export.wrongPassword" } });
});

test("a person's tries at their password are counted, whichever session makes them", async () => {
  const limited = { ...context, rateLimits: (await import("../connector/limits.ts")).memoryRateLimits() };
  const attempt = () => call(router.organization.confirm, { password: "wrong" }, { context: limited });
  for (let i = 0; i < 5; i++) await expect(attempt()).rejects.toMatchObject({ data: { key: "export.wrongPassword" } });
  await expect(attempt()).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS", data: { key: "export.tooManyTries" } });
});

test("while an export is made, nothing plain reaches the disk, and nothing stays there once it ends, fails or is left", async () => {
  await fill(context);
  await confirmed(context);
  const { body } = await start(context);
  const reader = body.getReader();
  let seen = 0;
  const look = async () => {
    for (const file of await readdir(context.exportsDir, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const held = await readFile(join(file.parentPath, file.name)).catch(() => Buffer.alloc(0));
      if (held.length === 0) continue;
      seen++;
      expect(held.includes(MARK)).toBe(false);
      expect(held.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
    }
  };
  for (let over = false; !over;) {
    ({ done: over } = await reader.read());
    await look();
  }
  expect(seen).toBeGreaterThan(0);
  expect(await readdir(context.exportsDir)).toEqual([]);

  // Left halfway: what waited goes, the transaction ends, and another export starts.
  const left = (await start(context)).body.getReader();
  await left.read();
  await left.cancel();
  expect(await readdir(context.exportsDir)).toEqual([]);
  await bytesOf((await start(context)).body);
  expect(await readdir(context.exportsDir)).toEqual([]);
});

test("an export that fails midway ends as an error, what was given reads as cut short, and starting again works", async () => {
  await fill(context);
  await call(router.files.upload, { tableId: context.tableId, file: new File(["contents"], "notes.txt") }, { context });
  await confirmed(context);
  const stream = context.files.stream.bind(context.files);
  let reads = 0;
  // There as the workspace is checked, gone from the store as its turn comes.
  // With one connection, it is checked twice.
  const checks = onPostgres ? 1 : 2;
  const files = { ...context.files, stream: (owner: string, id: string) => (++reads > checks ? Promise.resolve(null) : stream(owner, id)) };
  const { body } = await start({ ...context, files });
  const given: Uint8Array[] = [];
  await expect(
    (async () => {
      for await (const piece of body as AsyncIterable<Uint8Array>) given.push(piece);
    })(),
  ).rejects.toThrow();
  expect(await opened(Buffer.concat(given))).toMatchObject({ ok: false, problems: [{ key: "archive.cutShort" }] });
  expect(await readdir(context.exportsDir)).toEqual([]);
  const read = await opened(await bytesOf((await start(context)).body));
  expect(read.ok).toBe(true);
});

test("an export's transaction says it is the export of its workspace, and says nothing once it ends", async () => {
  const exporting = async (on: { execute: typeof context.db.execute }) =>
    ((await on.execute(sql`select current_setting('dispand.export', true) as v`)) as unknown as { rows: { v: string | null }[] }).rows[0]!.v;
  const said = await withWorkspace({ ...context, address: context.auth.options.baseURL }, async (_model, _names, { tx, authTx }) => [
    await exporting(tx),
    await exporting(authTx),
  ]);
  expect(said).toEqual([context.workspaceId, context.workspaceId]);
  expect([null, ""]).toContain(await exporting(context.db));
  // Its sign-ins read on an install's own database for them, in a transaction that says so too.
  const authDb = await createDb("pglite://memory");
  onTestFinished(() => closeDb(authDb));
  const onAuth = await withWorkspace({ ...context, authDb, address: context.auth.options.baseURL }, (_model, _names, { authTx }) => exporting(authTx));
  expect(onAuth).toBe(context.workspaceId);
  expect([null, ""]).toContain(await exporting(authDb));
});

test("each table's cursors are closed once read: none waits for the end of the export's transaction", async () => {
  await fill(context);
  const left = await withWorkspace({ ...context, address: context.auth.options.baseURL }, async (model, _names, { tx }) => {
    await planArchive(model);
    return ((await tx.execute(sql`select name from pg_cursors where name like 'export%'`)) as unknown as { rows: unknown[] }).rows;
  });
  expect(left).toEqual([]);
});

test("a file the store has lost is refused by its name before anything is given", async () => {
  await call(router.files.upload, { tableId: context.tableId, file: new File(["contents"], "notes.txt") }, { context });
  const lost = { ...context, files: { ...context.files, stream: () => Promise.resolve(null) } };
  await expect(planOf(lost)).rejects.toMatchObject({
    data: { key: "export.fileLost", values: { file: "notes.txt" } },
  });
  // The next check isn't kept out by the one refused.
  await expect(planOf(context)).resolves.toEqual({ changes: [], more: 0, signUpAgain: 0, shared: false });
});

test("a lost file of someone's private conversation is refused by whose conversation it is, never by its name; once shared, by its name", async () => {
  const { workspaceId } = context;
  await context.db.insert(db.runs).values({ id: "run_mia", workspaceId, ownerId: "mia", version: 1, status: "succeeded", conversationId: "run_mia" });
  await context.db.insert(db.attachments).values({
    ...{ id: "att_mia", workspaceId, ownerId: "mia", jobId: "run_mia", name: `${MARK}.pdf` },
    ...{ mime: "application/octet-stream", size: 1, image: false },
  });
  const lost = { ...context, files: { ...context.files, stream: () => Promise.resolve(null) } };
  const refused = (await planOf(lost).catch((err: unknown) => err)) as Error & { data: unknown };
  expect(refused).toMatchObject({ data: { key: "export.fileLostPrivate", values: { person: "mia" } } });
  expect(JSON.stringify([refused.message, refused.data])).not.toContain(MARK);
  await context.db.update(db.runs).set({ sharedAt: new Date() }).where(eq(db.runs.id, "run_mia"));
  await expect(planOf(lost)).rejects.toMatchObject({ data: { key: "export.fileLost", values: { file: `${MARK}.pdf` } } });
});

test("the check names each change the format needs by its item, and never by a value; one of a private thing without its name", async () => {
  const { workspaceId } = context;
  // A widget on someone's own page still names a field that is gone.
  await context.db.insert(db.pages).values({ id: newId("page"), workspaceId, ownerId: "mia", title: `${MARK}-title` });
  await context.db.insert(db.widgets).values({
    ...{
      id: newId("widget"),
      ownerId: "mia",
      pageId: sql`(select id from pages where owner_id = 'mia')`,
      type: "grid",
      title: `${MARK}-widget`,
      tableId: context.tableId,
    },
    ...{
      config: { fieldIds: ["fld_gone"], coverFieldId: null } as never,
      layout: Object.fromEntries(["lg", "md", "sm"].map((k) => [k, { x: 0, y: 0, w: 1, h: 4 }])) as never,
    },
  });
  const plan = await planOf(context);
  expect(plan).toEqual({ changes: [{ key: "export.unnamed.removed", values: { at: "fieldIds" } }], more: 0, signUpAgain: 0, shared: false });
  expect(JSON.stringify(plan)).not.toContain(MARK);
});

test("each export writes one Audit row, of kinds and counts, and tells every member in their Inbox", async () => {
  await confirmed(context);
  await bytesOf((await start(context)).body);
  const rows = await auditOf(context, "workspace.exported");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ actor: { type: "user", userId: context.ownerId }, resourceType: "workspace", resourceId: context.workspaceId, result: "ok" });
  expect(rows[0]!.details).toEqual({
    purpose: "backup",
    people: 2,
    tables: 1,
    rows: 1,
    files: 0,
    agents: 1,
    triggers: 0,
    workflows: 0,
    tools: 0,
    jobs: 0,
    messages: 0,
  });

  const max = { ...context, ...naming(await personContext(context, "max", "manager"), context) };
  const noticesOf = (who: object) => call(router.questions.notices, { status: "pending" }, { context: who as Owner });
  for (const who of [context, context.member]) {
    const [notice, ...others] = await noticesOf(who);
    expect(others).toEqual([]);
    expect(notice!.notice).toEqual({
      kind: "notice",
      notice: "exported",
      by: "Ada",
      workspace: "Main workspace",
      at: expect.any(String) as string,
      purpose: "backup",
    });
  }
  // Theirs alone: whoever joined since, a manager too, was told nothing, and closing one's own leaves the others'.
  expect(await noticesOf(max)).toEqual([]);
  const [mine] = await noticesOf(context.member);
  await expect(call(router.questions.acknowledge, { questionId: mine!.id }, { context })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await call(router.questions.acknowledge, { questionId: mine!.id }, { context: context.member });
  expect(await noticesOf(context.member)).toEqual([]);
  expect(await noticesOf(context)).toHaveLength(1);
});

test("on an install several organizations share, every member is told in their Inbox before a byte of the copy is written, as where one organization is alone", async () => {
  await personContext(context, "max", "manager");
  onTestFinished(() => setTenancy(context.db, shared));
  setTenancy(context.db, { ...shared, severalOrganizations: true });
  await confirmed(context);
  /** Whom the notice reached as the file was told of, before its write began, by how many bytes had come by then. */
  const told: Promise<{ people: string[]; bytes: number }>[] = [];
  let bytes = 0;
  const { engine } = context;
  vi.spyOn(engine, "questionChanged").mockImplementation(() => {
    const at = bytes;
    told.push(
      context.db
        .select({ addresseeId: db.questions.addresseeId })
        .from(db.questions)
        .where(sql`${db.questions.payload} ->> 'notice' = 'exported'`)
        .then((rows) => ({ people: rows.map((r) => r.addresseeId!).sort(), bytes: at })),
    );
  });
  const reader = (await start(context)).body.getReader();
  for (let read = await reader.read(); !read.done; read = await reader.read()) bytes += read.value.length;
  expect(await Promise.all(told)).toEqual([{ people: [context.ownerId, "max", "mia"].sort(), bytes: 0 }]);
  expect(bytes).toBeGreaterThan(0);
});

test("an install several organizations share only exports: a move is refused before anything is held, readied, stopped or told, and a backup goes", async () => {
  onTestFinished(() => setTenancy(context.db, shared));
  setTenancy(context.db, { ...shared, severalOrganizations: true });
  await confirmed(context);
  const { workspaceId } = context;
  const refusal = { code: "FORBIDDEN", data: { key: "export.onlyExports" } };
  await expect(start(context, "move")).rejects.toMatchObject(refusal);
  await expect(call(router.organization.readyWorkspace, { workspaceId }, { context })).rejects.toMatchObject(refusal);
  await expect(call(router.organization.stopAtWork, { workspaceId }, { context })).rejects.toMatchObject(refusal);
  const held = () => call(router.workspace.held, undefined, { context: context.member });
  expect(await held()).toEqual({ ...AUTOMATIONS_ON, held: false, readying: false, exportedAt: null, late: 0 });
  expect(await auditOf(context, "workspace.held")).toEqual([]);
  expect(await auditOf(context, "workspace.exported")).toEqual([]);
  expect(await call(router.questions.notices, { status: "pending" }, { context: context.member })).toEqual([]);
  expect((await planOf(context)).shared).toBe(true);
  expect(await opened(await bytesOf((await start(context)).body))).toMatchObject({ ok: true, model: { purpose: "backup" } });
  expect(await held()).toEqual({ ...AUTOMATIONS_ON, held: false, readying: false, exportedAt: null, late: 0 });
});

test("to move, the workspace is held first and stays so until its owner, confirmed again, releases it", async () => {
  await confirmed(context);
  const { workspaceId } = context;
  const read = await opened(await bytesOf((await start(context, "move")).body));
  expect(read).toMatchObject({ ok: true, model: { purpose: "move" } });
  const held = () => call(router.workspace.held, undefined, { context: context.member });
  expect(await held()).toEqual({ ...AUTOMATIONS_ON, held: true, readying: false, exportedAt: expect.any(Date) as Date, late: 0 });
  await expect(call(router.tables.create, { name: "Late" }, { context })).rejects.toMatchObject({ data: { key: "workspace.held" } });
  expect((await auditOf(context, "workspace.held")).length).toBe(1);
  // Told once all of it could go in, held by then; it is closed once the workspace takes changes again.
  const notices = () => call(router.questions.notices, { status: "pending" }, { context: context.member });
  const [notice] = await notices();
  expect(notice!.notice).toMatchObject({ notice: "exported", purpose: "move" });
  const close = () => call(router.questions.acknowledge, { questionId: notice!.id }, { context: context.member });
  await expect(close()).rejects.toMatchObject({ data: { key: "workspace.held" } });
  // Moved again, as after a download cut short, or kept as a backup: each tells of itself, under the hold it found.
  const exportedAt = async () => (await held()).exportedAt;
  const moved = await exportedAt();
  expect(await opened(await bytesOf((await start(context)).body))).toMatchObject({ ok: true, model: { purpose: "backup" } });
  expect(await exportedAt()).toEqual(moved);
  await bytesOf((await start(context, "move")).body);
  expect(await notices()).toHaveLength(3);
  expect(await auditOf(context, "workspace.exported")).toHaveLength(3);
  expect((await auditOf(context, "workspace.held")).length).toBe(1);

  await context.db.delete(db.verification);
  await expect(call(router.organization.releaseWorkspace, { workspaceId }, { context })).rejects.toMatchObject({ data: { key: "export.notConfirmed" } });
  expect((await held()).held).toBe(true);
  await confirmed(context);
  await call(router.organization.releaseWorkspace, { workspaceId }, { context });
  expect(await held()).toEqual({ ...AUTOMATIONS_ON, held: false, readying: false, exportedAt: null, late: 0 });
  expect((await auditOf(context, "workspace.released")).length).toBe(1);
  await close();
  await call(router.tables.create, { name: "Late" }, { context });
});

test("to move while a Job is at work, nothing is held, and nobody is told of a copy that wasn't made", async () => {
  await confirmed(context);
  const { runId } = await jobIdentity(context);
  const { sessionId, runnerId } = await launchedStep(context.db, runId);
  await contained(context.db, runnerId!);
  // This context's runner never connected: its session is listed as its start would have been.
  await context.db.transaction((tx) => openSession(tx, { runnerId: runnerId!, sessionId, runId }));
  const away = { kind: "runner", runnerId, name: "Job runner", why: "away" };
  await expect(start(context, "move")).rejects.toMatchObject({
    code: "CONFLICT",
    data: { key: "workspace.atWork", atWork: [{ kind: "session", runId, name: "Job agent", runner: "Job runner" }, away] },
  });
  expect(await call(router.workspace.held, undefined, { context })).toEqual({ ...AUTOMATIONS_ON, held: false, readying: false, exportedAt: null, late: 0 });
  expect(await auditOf(context, "workspace.held")).toEqual([]);
  expect(await auditOf(context, "workspace.exported")).toEqual([]);
  expect(await call(router.questions.notices, { status: "pending" }, { context })).toEqual([]);
  await context.db.update(db.stepRuns).set({ working: false, status: "succeeded" }).where(eq(db.stepRuns.runId, runId));
  await context.db.update(db.runs).set({ status: "succeeded", finishedAt: new Date() }).where(eq(db.runs.id, runId));
  await context.db.transaction((tx) => listSessions(tx, runnerId!, [], true));
  await bytesOf((await start(context, "move")).body);
  expect(await auditOf(context, "workspace.exported")).toHaveLength(1);
});

/** A webhook of the workspace, sent a delivery of each key. */
async function webhook() {
  const input = { agentId: context.agentId, name: "Hook", instructions: "Go.", concurrency: "parallel", config: { kind: "webhook" } } as const;
  const { id } = await call(router.triggers.create, input, { context });
  const { path } = await call(router.triggers.replaceUrl, { id }, { context });
  return async (key: string) => {
    const body = JSON.stringify({ key });
    const sent = { body, raw: Buffer.from(body), bytes: body.length, contentType: "application/json", key };
    const { result } = await receiveDelivery(context.db, context.secrets, {
      ...{
        secret: path.slice("/hooks/".length),
        signatures: { github: null, githubEvent: null, stripe: null, hmac: null, standard: null, standardId: null, standardTimestamp: null },
      },
      ...sent,
    });
    return result;
  };
}

test("deliveries sent around a release never go past what an export takes: it passes before they are handed over, and after", async () => {
  const send = await webhook();
  await setHeld(context, true);
  for (let i = 0; i < MAX_WAITING_DELIVERIES - 1; i++) expect(await send(`held${i}`)).toBe("stored");
  await setHeld(context, false);
  const results = [];
  for (let i = 0; i < MAX_WAITING_DELIVERIES; i++) results.push(await send(`after${i}`));
  expect(results.filter((r) => r === "stored")).toHaveLength(1);
  expect(await planOf(context)).toMatchObject({ more: 0 });
  await replayDeliveries(context.db);
  expect(await planOf(context)).toMatchObject({ more: 0 });
  expect(await context.db.select().from(db.pollItems).where(eq(db.pollItems.status, "deferred"))).toHaveLength(MAX_WAITING_DELIVERIES);
});

test("a delivery that comes after a move's file was read is kept here and counted, whatever time it was received at, and starts its Job after a release", async () => {
  await confirmed(context);
  const send = await webhook();
  const held = () => call(router.workspace.held, undefined, { context: context.member });
  await setHeld(context, true);
  expect(await send("in the file")).toBe("stored");
  expect(await held()).toMatchObject({ exportedAt: null, late: 0 });
  // Marked in the workspace's scope, though the browser's read calls it: an install with row security would otherwise mark none.
  const marking: unknown[] = [];
  const update = context.db.update.bind(context.db);
  vi.spyOn(context.db, "update").mockImplementation((table) => {
    if (table === db.heldDeliveries) marking.push(currentScope());
    return update(table);
  });
  // The export says it was made a minute from now: what comes after its read is received before that, as one whose write
  // committed after the read began but was received before.
  const later = { ...context, now: () => new Date(Date.now() + 60_000) };
  const read = await opened(
    await bytesOf((await call(startExport, { workspaceId: context.workspaceId, purpose: "move", passphrase: PASSPHRASE }, { context: later })).body),
  );
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect(await held()).toMatchObject({ exportedAt: expect.any(Date) as Date, late: 0 });
  expect(marking).toEqual([expect.objectContaining({ workspaceId: context.workspaceId })]);
  vi.restoreAllMocks();
  for (const key of ["late 1", "late 2", "late 1"]) await send(key);
  expect(await held()).toMatchObject({ held: true, late: 2 });
  expect((await context.db.select().from(db.heldDeliveries)).map((d) => d.itemId)).toEqual(["key:in the file", "key:late 1", "key:late 2"]);

  await call(router.organization.releaseWorkspace, { workspaceId: context.workspaceId }, { context });
  expect(await held()).toMatchObject({ exportedAt: null, late: 0 });
  await replayDeliveries(context.db);
  expect((await context.db.select().from(db.pollItems)).map((d) => d.itemId)).toEqual(["key:in the file", "key:late 1", "key:late 2"]);
});

test("a delivery the last whole file lacks stays late when a later export of the move fails midway, though that one's read found it", async () => {
  await confirmed(context);
  const send = await webhook();
  const held = () => call(router.workspace.held, undefined, { context: context.member });
  await call(router.files.upload, { tableId: context.tableId, file: new File(["contents"], "notes.txt") }, { context });
  await setHeld(context, true);
  expect(await send("in the file")).toBe("stored");
  const read = await opened(await bytesOf((await start(context, "move")).body));
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect(await send("late")).toBe("stored");
  expect(await held()).toMatchObject({ held: true, late: 1 });
  // There as the workspace is checked, gone from the store as its turn comes. With one connection, it is checked twice.
  const stream = context.files.stream.bind(context.files);
  let reads = 0;
  const checks = onPostgres ? 1 : 2;
  const files = { ...context.files, stream: (owner: string, id: string) => (++reads > checks ? Promise.resolve(null) : stream(owner, id)) };
  await expect((async () => bytesOf((await start({ ...context, files }, "move")).body))()).rejects.toThrow();
  expect(await held()).toMatchObject({ held: true, late: 1 });
});

// PGlite's one connection is the export's meanwhile.
test.runIf(onPostgres)("a delivery whose write commits once the move's file is being read is counted, though it was received before", async () => {
  await confirmed(context);
  const send = await webhook();
  await call(router.files.upload, { tableId: context.tableId, file: new File(["contents"], "notes.txt") }, { context });
  await setHeld(context, true);
  expect(await send("in the file")).toBe("stored");
  // The workspace is being read: its files are checked once its deliveries were numbered, before the export is told.
  const stream = context.files.stream.bind(context.files);
  let sent = false;
  const files = {
    ...context.files,
    stream: async (owner: string, id: string) => {
      if (!sent) expect(await send("during")).toBe("stored");
      sent = true;
      return stream(owner, id);
    },
  };
  // Received before the time the export says it was made.
  const later = { ...context, files, now: () => new Date(Date.now() + 60_000) };
  const read = await opened(
    await bytesOf((await call(startExport, { workspaceId: context.workspaceId, purpose: "move", passphrase: PASSPHRASE }, { context: later })).body),
  );
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect((await all(read.model.items)).map((i) => i.key)).toEqual(["key:in the file"]);
  expect(await call(router.workspace.held, undefined, { context: context.member })).toMatchObject({ held: true, late: 1 });
});

test("one export at a time, and one nobody reads any more ends by itself", async () => {
  await confirmed(context);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const { body } = await start(context);
  const reader = body.getReader();
  await reader.read();
  await expect(start(context)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "export.underWay" } });
  vi.advanceTimersByTime(2 * 60_000);
  await expect(reader.read()).rejects.toThrow();
  vi.useRealTimers();
  await vi.waitFor(async () => expect(await readdir(context.exportsDir)).toEqual([]));
  await vi.waitFor(async () => bytesOf((await start(context)).body));
});

test("an expired invitation stays behind, so that loading the file e-mails nobody it no longer invites", async () => {
  const invite = (email: string, expiresAt: Date) =>
    context.db.insert(db.workspaceInvitations).values({
      ...{ id: newId("inv"), workspaceId: context.workspaceId, inviterId: context.ownerId, email, role: "member" as const },
      ...{ tokenHash: newId("hash"), expiresAt },
    });
  await invite("still@example.com", new Date(Date.now() + 86_400_000));
  await invite("expired@example.com", new Date(Date.now() - 1000));
  await confirmed(context);
  const read = await opened(await bytesOf((await start(context)).body));
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect((await all(read.model.invitations)).map((i) => i.email)).toEqual(["still@example.com"]);
});

test("an open page request stays on the install: the file says how many, and nothing of what they ask", async () => {
  const pageId = newId("page");
  await context.db.insert(db.pages).values({ id: pageId, workspaceId: context.workspaceId, ownerId: context.ownerId, title: "Expenses" });
  const ask = async (status: "pending" | "answered") => {
    const requestId = newId("preq");
    const yes = { call: "rows_update", input: { note: `${MARK}-asked` } };
    await context.db.insert(db.pageRequests).values({ id: requestId, workspaceId: context.workspaceId, pageId, version: 1, requesterId: context.ownerId, yes });
    await context.db.insert(db.questions).values({
      ...{ id: newId("q"), addresseeId: "mia", pageRequestId: requestId, placement: "notifications", kind: "approval", status },
      payload: { kind: "permission", toolName: yes.call, input: yes.input as never, canAlwaysAllow: false },
    });
  };
  await ask("pending");
  await ask("pending");
  await ask("answered");
  await confirmed(context);
  const bytes = await bytesOf((await start(context)).body);
  const read = await opened(bytes);
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect(read.model.pageRequestsLeft).toBe(2);
  expect((await all(read.model.questions)).filter((q) => q.kind === "approval")).toEqual([]);
});

test("a workspace's file holds nothing of another's, nor how someone who left it signs in", async () => {
  const other = { organizationId: "org_other", workspaceId: "ws_other" };
  await context.db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  onTestFinished(() => context.db.execute(sql`alter table workspaces enable trigger workspaces_limit`).then(() => {}));
  await context.db.insert(db.organizations).values({ id: other.organizationId, name: `${MARK}-other` });
  await context.db.insert(db.workspaces).values({ id: other.workspaceId, name: `${MARK}-other`, organizationId: other.organizationId });
  await context.db.insert(db.user).values({ id: "olga", name: "Olga", email: "olga@example.com" });
  await context.db.insert(db.account).values({ id: "acct_olga", accountId: "olga", providerId: "credential", userId: "olga", password: "hash" });
  await context.db.insert(db.tables).values({ id: newId("tbl"), workspaceId: other.workspaceId, ownerId: "olga", name: `${MARK}-other` });
  // Mia made something here, then left.
  await context.db.update(db.tables).set({ ownerId: "mia" }).where(eq(db.tables.id, context.tableId));
  await context.db.delete(db.workspaceMembers).where(eq(db.workspaceMembers.userId, "mia"));
  await confirmed(context);
  const read = await opened(await bytesOf((await start(context)).body));
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const { model } = read;
  expect((await all(model.tables)).map((t) => t.name)).toEqual(["Deals"]);
  expect((await all(model.people)).map((p) => [p.name, p.role, p.organizationRole])).toEqual([
    ["Ada", null, "owner"],
    ["mia", null, "member"],
  ]);
  expect((await all(model.accounts)).map((a) => a.personId)).toEqual(["p1"]);
  expect((await all(model.organizations)).map((o) => o.name)).toEqual(["My organization"]);
});

test("while the workspace is checked the file goes on coming, and nobody is told until it all can go in", async () => {
  await call(router.files.upload, { tableId: context.tableId, file: new File(["contents"], "notes.txt") }, { context });
  await confirmed(context);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => void vi.useRealTimers());
  const { stream } = context.files;
  /** The check waits for a file's bytes, until `answer` gives them or says they are gone. */
  const slowly = async () => {
    let answer!: (there: boolean) => void;
    const there = new Promise<boolean>((resolve) => (answer = resolve));
    const files = { ...context.files, stream: async (owner: string, id: string) => ((await there) ? stream(owner, id) : null) };
    const reader = (await start({ ...context, files })).body.getReader();
    const given = [(await reader.read()).value!];
    expect(Buffer.from(given[0]!).subarray(0, 21).toString()).toBe("age-encryption.org/v1");
    let seconds = 0;
    const next = reader.read();
    let came = false;
    void next.then(
      () => (came = true),
      () => {},
    );
    // A proxy ends an answer that says nothing for a minute: something comes sooner, again and again.
    for (; !came && seconds < 60; seconds += 10) {
      vi.advanceTimersByTime(10_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(seconds).toBeLessThanOrEqual(30);
    given.push((await next).value!);
    // PGlite's one connection is the export's meanwhile.
    if (onPostgres) expect(await auditOf(context, "workspace.exported")).toEqual([]);
    return { answer, reader, given };
  };
  const refused = await slowly();
  refused.answer(false);
  await expect(
    (async () => {
      while (!(await refused.reader.read()).done);
    })(),
  ).rejects.toThrow();
  expect(await auditOf(context, "workspace.exported")).toEqual([]);
  expect(await call(router.questions.notices, { status: "pending" }, { context })).toEqual([]);

  const { answer, reader, given } = await slowly();
  answer(true);
  for (let next = await reader.read(); !next.done; next = await reader.read()) given.push(next.value);
  // What kept it coming is no part of the archive.
  expect(await opened(Buffer.concat(given))).toMatchObject({ ok: true, model: { workspace: "Main workspace" } });
  expect(await auditOf(context, "workspace.exported")).toHaveLength(1);
});

test("a Tool step's call that hadn't ended is in the copy as one that may have run, its run failed with it: nothing runs it again there", async () => {
  await confirmed(context);
  const [table] = await call(router.tables.list, undefined, { context });
  const workflow = await call(router.workflows.create, { name: "Ship" }, { context });
  const [version] = await context.db.select().from(db.workflowVersions).where(eq(db.workflowVersions.workflowId, workflow.id));
  await context.db.insert(db.tools).values({
    ...{ id: "tool_gh", workspaceId: context.workspaceId, ownerId: context.ownerId, name: "GitHub", kind: "http", url: "https://t.example.com" },
    ...{ transport: "streamable-http", actions: [{ name: "release", description: "", inputSchema: { type: "object" } }] },
  });
  const def: WorkflowDef = {
    trigger: { type: "manual", field: { id: "n_go", key: "go", type: "button", label: "Go" } },
    steps: [
      { id: "n_tool", key: "tool", type: "tool", name: "Release", toolId: "tool_gh", action: "release", inputs: [] },
      { id: "n_data", key: "data", type: "data", name: "Add", action: "create-row", tableId: table!.id, inputs: [] },
    ],
    edges: [
      { from: "n_go", to: "n_tool" },
      { from: "n_tool", to: "n_data" },
    ],
  };
  await context.db.update(db.workflowVersions).set({ def }).where(eq(db.workflowVersions.workflowId, workflow.id));
  const run = { workspaceId: context.workspaceId, ownerId: context.ownerId, workflowId: workflow.id, version: version!.version };
  await context.db.insert(db.runs).values({ id: "run_cut", ...run, status: "running" });
  const startedAt = new Date("2026-11-05T10:00:00Z");
  const steps = [
    { id: "sr_go", nodeId: "n_go", status: "succeeded" as const, startedAt, finishedAt: startedAt },
    { id: "sr_tool", nodeId: "n_tool", status: "running" as const, startedAt },
    { id: "sr_data", nodeId: "n_data", status: "pending" as const },
  ];
  await context.db.insert(db.stepRuns).values(steps.map((s) => ({ ...s, runId: "run_cut" })));
  // Its process died in the call: no call lasts so long, so a move doesn't wait for it, and a backup is made too. Both say the same of it.
  const copied = async (purpose: "move" | "backup") => {
    const read = await opened(await bytesOf((await start(context, purpose)).body));
    if (!read.ok) throw new Error(JSON.stringify(read.problems));
    const failed = { status: "failed", error: TOOL_RESTARTED, finishedAt: "2026-11-05T10:00:00.000Z" };
    const [job] = (await all(read.model.jobs)).filter((j) => j.source === "workflow");
    expect(job).toMatchObject(failed);
    const made = (await all(read.model.steps)).filter((s) => s.jobId === job!.id);
    expect(made.find((s) => s.nodeId === "n_tool")).toMatchObject(failed);
    expect(made.find((s) => s.nodeId === "n_data")).toMatchObject({ status: "pending", error: null });
  };
  await copied("backup");
  await setHeld(context, true);
  await copied("move");
  expect((await context.db.select({ status: db.runs.status }).from(db.runs).where(eq(db.runs.id, "run_cut")))[0]).toEqual({ status: "running" });
});

test.runIf(onPostgres)(
  "a release that lands as an export starts either waits until it read its moment, or stops it: never a file of a workspace at work",
  async () => {
    await confirmed(context);
    const { db: at, workspaceId, ownerId } = context;
    const heldAt = new Date();
    await setHeld(context, true, heldAt);
    const from = {
      db: at,
      authDb: at,
      files: context.files,
      secrets: context.secrets,
      auth: context.auth,
      workspaceId,
      organizationId: context.organizationId,
      ownerId,
      address: "https://dispand.test",
      heldAt,
    };
    const late = () => at.insert(db.tables).values({ id: "tb_late", workspaceId, ownerId, name: "Late" });
    // It read its moment: what comes after the release isn't in it, and it goes on.
    const names = await withWorkspace(from, async (model) => {
      await setHeld(context, false);
      await late();
      return model.tables.map((t) => t.name);
    });
    expect(names).toEqual(["Deals"]);
    // Released, or held again since, before it starts: nothing is read.
    const read = vi.fn(async () => {});
    await expect(withWorkspace(from, read)).rejects.toThrow("released");
    await setHeld(context, true, new Date(heldAt.getTime() + 1));
    await expect(withWorkspace(from, read)).rejects.toThrow("released");
    expect(read).not.toHaveBeenCalled();
    // One under way, not committed yet, is waited for.
    const now = new Date(heldAt.getTime() + 2);
    await setHeld(context, false);
    await setHeld(context, true, now);
    let commit!: () => void;
    const committing = new Promise<void>((resolve) => (commit = resolve));
    let began!: () => void;
    const begun = new Promise<void>((resolve) => (began = resolve));
    const releasing = at.transaction(async (tx) => {
      await markHeld(tx, { workspaceId, ownerId, hold: false, now });
      began();
      await committing;
    });
    await begun;
    const starting = withWorkspace({ ...from, heldAt: now }, read).catch((err: unknown) => String(err));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(read).not.toHaveBeenCalled();
    commit();
    await releasing;
    expect(await starting).toContain("released");
    expect(read).not.toHaveBeenCalled();
  },
);

// PGlite's one connection is the export's meanwhile.
test.skipIf(!onPostgres)(
  "a workspace released while it is checked isn't marked as exported: the export stops, with no Audit row of a file, and nobody is told of one",
  async () => {
    await call(router.files.upload, { tableId: context.tableId, file: new File(["contents"], "notes.txt") }, { context });
    await confirmed(context);
    const { workspaceId } = context;
    const { stream } = context.files;
    for (const heldAgain of [false, true]) {
      const files = {
        ...context.files,
        stream: async (owner: string, id: string) => {
          await call(router.organization.releaseWorkspace, { workspaceId }, { context });
          if (heldAgain) await call(router.organization.holdWorkspace, { workspaceId }, { context });
          return stream(owner, id);
        },
      };
      await expect((async () => bytesOf((await start({ ...context, files }, "move")).body))()).rejects.toThrow();
      expect(await call(router.workspace.held, undefined, { context })).toEqual({
        ...AUTOMATIONS_ON,
        held: heldAgain,
        readying: false,
        exportedAt: null,
        late: 0,
      });
      expect(await auditOf(context, "workspace.exported")).toEqual([]);
      expect(await call(router.questions.notices, { status: "pending" }, { context })).toEqual([]);
    }
  },
);

// A login of PostgreSQL's: PGlite has one.
test.skipIf(!onPostgres)("a database login without the right to create temporary tables exports a workspace", async () => {
  const [{ name } = { name: "" }] = ((await context.db.execute(sql`select current_database() as name`)) as unknown as { rows: { name: string }[] }).rows;
  const role = `app_${name}`;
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
  await confirmed(context);
  const read = await opened(await bytesOf((await start({ ...context, db: login, authDb: login }, "move")).body));
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect(await all(read.model.rows)).toHaveLength(1);
  expect(await auditOf(context, "workspace.exported")).toHaveLength(1);
});

test("the notification keys go with a workspace whose install holds its organization alone, never from one several share", async () => {
  await call(
    router.push.subscribe,
    { endpoint: "https://push.example.com/1", keys: { p256dh: "p256dh-key", auth: "auth-key" }, language: "en" },
    { context: context.member as never },
  );
  const { publicKey, privateKey } = await vapidKeys(context.db, context.secrets);
  onTestFinished(() => setTenancy(context.db, shared));
  await confirmed(context);
  for (const severalOrganizations of [false, true]) {
    setTenancy(context.db, { ...shared, severalOrganizations });
    const bytes = await bytesOf((await start(context)).body);
    const read = await opened(bytes);
    if (!read.ok) throw new Error(JSON.stringify(read.problems));
    expect(await all(read.model.pushKeys)).toMatchObject(severalOrganizations ? [] : [{ publicKey, privateKey }]);
    // A browser that then gets nothing is said.
    expect(await all(read.model.pushSubscriptions)).toMatchObject([{ endpoint: "https://push.example.com/1" }]);
    expect((await all(read.repairs)).map((r) => r.say.key)).toEqual(severalOrganizations ? ["archive.repair.notifications"] : []);
  }
});

test("of what the install holds for everyone, a copy from one several organizations share holds only its workspace's apps, and no key pair nor proof of an app", async () => {
  const { ownerId, organizationId, workspaceId } = context;
  const other = { organizationId: "org_other", workspaceId: "ws_other" };
  await context.db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  onTestFinished(() => context.db.execute(sql`alter table workspaces enable trigger workspaces_limit`).then(() => {}));
  await context.db.insert(db.organizations).values({ id: other.organizationId });
  await context.db.insert(db.workspaces).values({ id: other.workspaceId, name: "Other", organizationId: other.organizationId });
  await context.db.insert(db.user).values({ id: "olga", name: "Olga", email: "olga@example.com" });
  for (const [n, userId, at] of [["here", ownerId, { organizationId, workspaceId }] as const, ["there", "olga", other] as const]) {
    await context.db
      .insert(db.oauthClient)
      .values({ id: `cl_${n}`, clientId: `https://${n}.example.com/app`, name: n, redirectUris: [`https://${n}.example.com/cb`] });
    await context.db.insert(db.oauthResource).values({ id: `rs_${n}`, identifier: `https://${n}.example.com/mcp`, name: n });
    await context.db
      .insert(db.oauthClientResource)
      .values({ id: `cr_${n}`, clientId: `https://${n}.example.com/app`, resourceId: `https://${n}.example.com/mcp` });
    await context.db.insert(db.connectorGrants).values({ id: `cg_${n}`, userId, ...at, clientId: `https://${n}.example.com/app`, label: n });
    await context.db.insert(db.oauthClientAssertion).values({ id: `digest-${n}`, expiresAt: new Date(Date.now() + 60_000) });
  }
  await call(router.push.subscribe, { endpoint: "https://push.example.com/1", keys: { p256dh: "k", auth: "a" }, language: "en" }, { context });
  await vapidKeys(context.db, context.secrets);
  onTestFinished(() => setTenancy(context.db, shared));
  setTenancy(context.db, { ...shared, severalOrganizations: true });
  await confirmed(context);
  const read = await opened(await bytesOf((await start(context)).body));
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const { model } = read;
  expect((await all(model.clients)).map((c) => c.identifier)).toEqual(["https://here.example.com/app"]);
  expect((await all(model.resources)).map((r) => r.identifier)).toEqual(["https://here.example.com/mcp"]);
  expect(await all(model.clientResources)).toHaveLength(1);
  expect((await all(model.connections)).map((c) => c.label)).toEqual(["here"]);
  expect(await all(model.organizations)).toHaveLength(1);
  expect(await all(model.pushKeys)).toEqual([]);
  expect(await all(model.assertions)).toEqual([]);
});

test("a secret that no key of the install opens any more is left out and listed, and the rest goes", async () => {
  const NOWHERE = "http://127.0.0.1:9/mcp";
  await call(router.tools.create, { name: "Mail", url: `${NOWHERE}?token=${MARK}`, transport: "streamable-http", headers: { "x-key": MARK } }, { context });
  const signed = await call(router.tools.create, { name: "Calendar", url: NOWHERE, transport: "streamable-http", headers: {}, auth: "oauth" }, { context });
  await context.db
    .update(db.tools)
    .set({ oauthSealed: context.secrets.seal("{}", "any") })
    .where(eq(db.tools.id, signed.id));
  const hook = await call(router.triggers.create, { agentId: context.agentId, name: "Hook", instructions: "Go.", config: { kind: "webhook" } }, { context });
  await call(router.triggers.setSignature, { id: hook.id, preset: "github", secret: "a signing secret" }, { context });
  await call(router.push.subscribe, { endpoint: "https://push.example.com/1", keys: { p256dh: "k", auth: "a" }, language: "en" }, { context });
  await vapidKeys(context.db, context.secrets);
  // Its key was lost, and the install goes on with another: what is entered since opens.
  const context2 = { ...context, secrets: createSecretBox(randomBytes(32)) };
  await call(
    router.harnesses.create,
    { type: "cloud", name: "New", kind: "anthropic", model: "m", systemPrompt: "", apiKey: "new-key" },
    { context: context2 },
  );
  await call(router.push.subscribe, { endpoint: "https://push.example.com/2", keys: { p256dh: "k2", auth: "a2" }, language: "en" }, { context: context2 });

  const plan = await planOf(context2);
  const listed = plan.changes.map(({ key, values }) => [key, ...Object.values(values ?? {})]).toSorted();
  expect(listed).toEqual(
    [
      ["archive.repair.unopened", "Calendar", "oauth"],
      ["archive.repair.unopened", "Claude", "apiKey"],
      ["archive.repair.unopened", "Hook", "webhookSignature"],
      ["archive.repair.unopened", "Mail", "headers.x-key"],
      ["archive.repair.unopened", "Mail", "url"],
      ["export.unnamed.unopened", "keys"],
      ["export.unnamed.unopened", "privateKey"],
    ].toSorted(),
  );
  await confirmed(context2);
  const read = await opened(await bytesOf((await start(context2)).body));
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect(await all(read.model.secrets)).toMatchObject([{ field: "apiKey", value: "new-key" }]);
  expect((await all(read.model.tools)).map((t) => t.name).toSorted()).toEqual(["Calendar", "Mail"]);
  expect((await all(read.model.pushSubscriptions)).map((s) => s.endpoint)).toEqual(["https://push.example.com/2"]);
});

test("what an export keeps of each thing it numbers, and of each that is gone, isn't in the heap", async () => {
  const many = 100_000;
  // Each names a Job deleted since, of its own.
  await context.db.execute(sql`insert into ${db.audit} (id, workspace_id, owner_id, actor, action, resource_type, resource_id, result, details)
    select 'aud_' || upper(lpad(to_hex(i), 26, '0')), ${context.workspaceId}, ${context.ownerId}, '{"type":"scheduler"}', 'job.created', 'job',
      'run_' || upper(lpad(to_hex(i), 26, '0')), 'ok', '{}' from generate_series(1, ${many}::int) i`);
  const held = () => {
    globalThis.gc!();
    return process.memoryUsage().heapUsed;
  };
  const from = { ...context, address: context.auth.options.baseURL };
  const before = held();
  await withWorkspace(from, async (model, names) => {
    /** The name each pass gives the Job a row names, as one. */
    const pass = async () => {
      const hash = createHash("sha256");
      for await (const { resourceId } of model.audit!) hash.update(`${resourceId} `);
      return hash.digest("hex");
    };
    // The writer goes through each stream again, and refuses one that says otherwise.
    expect(await pass()).toBe(await pass());
    expect(names.count("audit")).toBeGreaterThan(many);
    // In maps of the process, they took over 30 MB.
    expect((held() - before) / 2 ** 20).toBeLessThan(8);
  });
});

// PGlite has one connection: nothing else writes while the export reads.
test.skipIf(!onPostgres)("all of it is of one moment, whatever is written while the file is read", async () => {
  await confirmed(context);
  const { body } = await start(context);
  const reader = body.getReader();
  const pieces = [(await reader.read()).value!];
  await call(router.tables.create, { name: "Late" }, { context });
  await call(router.tables.delete, { id: context.tableId }, { context });
  for (let next = await reader.read(); !next.done; next = await reader.read()) pieces.push(next.value);
  const read = await opened(Buffer.concat(pieces));
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  expect((await all(read.model.tables)).map((t) => t.name)).toEqual(["Deals"]);
  expect(await all(read.model.rows)).toHaveLength(1);
});

test("a file's name is one any system keeps", () => {
  const at = new Date("2026-03-04T23:00:00Z");
  expect(fileName("Élan & Co. / Ventes", at)).toBe("elan-co-ventes-2026-03-04.dispand");
  expect(fileName("../..", at)).toBe("workspace-2026-03-04.dispand");
  expect(fileName("営業", at)).toBe("営業-2026-03-04.dispand");
  // Of characters that take two units of UTF-16, four bytes each: cut between them, it is still one an address can carry.
  const long = fileName(`a${"𠮷".repeat(80)}`, at);
  expect(long).toBe(`a${"𠮷".repeat(58)}-2026-03-04.dispand`);
  expect(decodeURIComponent(encodeURIComponent(long))).toBe(long);
  expect(Buffer.byteLength(fileName("𠮷".repeat(80), at))).toBe(255);
});

test("a helper an Audit row names leaves its id behind: the export opens", async () => {
  await context.db.execute(sql`insert into ${db.audit} (id, workspace_id, owner_id, actor, action, resource_type, resource_id, result, details)
    values ('aud_01HELPERAUDIT0000000000000', ${context.workspaceId}, ${context.ownerId}, '{"type":"scheduler"}', 'helper.started', 'job',
      'run_01HELPERAUDIT0000000000000', 'ok', '{"helperId":"hlp_01HELPERAUDIT0000000000000"}')`);
  await confirmed(context);
  const read = await opened(await bytesOf((await start(context)).body));
  if (!read.ok) throw new Error(JSON.stringify(read.problems));
  const row = (await all(read.model.audit)).find((r) => r.action === "helper.started");
  expect(row?.details).toMatchObject({ helperId: expect.stringMatching(/^x[1-9]\d*$/) });
});
