import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@dispand/runner-protocol";
import { contentDigest } from "@dispand/runner-protocol/digest";
import { call } from "@orpc/server";
import { and, eq, getTableName, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { expect, onTestFinished, test, vi } from "vitest";
import { WebSocket } from "ws";
import { type MemoryArchive, memoryArchive } from "../archive/entries.ts";
import type { Kind } from "../archive/format.ts";
import { BYTES, FILES, history, type History, setup, type Setup, withHistory } from "../archive/test-fixture.ts";
import { each } from "../archive/test-support.ts";
import { writeArchive } from "../archive/write.ts";
import { openAttachment, sweepAttachments } from "../data/files.ts";
import { closeDb, openDb } from "../db/client.ts";
import * as db from "../db/schema.ts";
import { withWorkspace } from "../exports/workspace.ts";
import { readEntry } from "../plugins/marketplace-procedures.ts";
import { fixtureRepo, skillMd } from "../plugins/test-support.ts";
import { subscriptionKeysAad, vapidKeys } from "../push/keys.ts";
import { sweepContent } from "../retention/sweep.ts";
import { router } from "../rpc/router.ts";
import { issueGrant } from "../runners/grants.ts";
import { findRunnerByToken } from "../runners/pairing.ts";
import { personContext, secondWorkspace, setHeld } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { upgradeRunner } from "../runners/upgrade.ts";
import { pastHold } from "../workspace/hold.ts";
import { accepted, confirmed, everything, naming, type Owner, review, run, sealed, send, setUp, upload } from "./test-support.ts";
import { type Contents, contentsOf, said } from "./test-support-compare.ts";

/** The address of the fixture's install. */
const ADDRESS = "https://dispand.example.com";
const NONE = { conversations: 0, memories: 0, pages: 0 };
/** `at`, whose install answers at the file's address. */
const answering = (at: Owner): Owner => ({ ...at, auth: { ...at.auth, options: { ...at.auth.options, baseURL: ADDRESS } } }) as Owner;

/** The fixture as a workspace has it: its plugin in a repository, and each file either a skill's or one a person sent. */
async function fixture(change: (given: Setup & History) => void = () => {}) {
  const repo = fixtureRepo({
    "plugins/greeter/.claude-plugin/plugin.json": JSON.stringify({ name: "greeter", version: "1.2.0" }),
    "plugins/greeter/skills/greet/SKILL.md": skillMd("greet"),
  });
  onTestFinished(repo.remove);
  const given = { ...setup(), ...history() };
  const [greeter, site] = given.plugins;
  if (greeter?.source !== "git" || site?.source !== "site") throw new Error("the fixture's plugins changed");
  const root = "plugins/greeter";
  Object.assign(greeter, { url: repo.url, sha: repo.sha, root });
  const source = { type: "git" as const, url: repo.url, path: root };
  const { nativeFiles } = await readEntry({ url: repo.url, kind: "marketplace" }, { name: "greeter", source }, true, repo.sha);
  greeter.native = { sha: repo.sha, digest: contentDigest(nativeFiles!), scanDigest: greeter.contentDigest, url: repo.url, root, files: [] };
  site.files = given.skills[0]!.upstream;
  const sent = { ...FILES[0]!, id: "a4", bytes: each([BYTES]) };
  given.changes[0]!.after.f3 = ["a4"];
  for (const { shown } of given.messages) if (shown?.kind === "record") for (const f of shown.fields) if (f.type === "attachment") f.fileIds = ["a4"];
  // Someone in the workspace, whose sign-in, limits and settings an export has.
  Object.assign(given.people[1]!, { role: "member", organizationRole: "member", archived: null });
  // Whose Job made it says which agent did.
  given.changes[1]!.agentId = "ag1";
  // And who signs in with a password of their own.
  given.accounts.push({ ...given.accounts[0]!, id: "ac3", personId: "p2" });
  change(given);
  const photo = { id: "a3", ownerId: "p2", jobId: "j1", name: "photo.png", mediaType: "image/png" as const, size: 13 };
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 1]);
  const files = [{ ...FILES[0]!, ownerId: null }, FILES[1]!, { ...photo, bytes: each([png]) }, sent];
  return withHistory({ ...given, files } as never);
}

/** The workspace's own export. */
async function exported(at: Owner) {
  const archive = memoryArchive();
  const { db, authDb, files, secrets, workspaceId, organizationId } = at;
  await withWorkspace({ db, authDb, files, secrets, workspaceId, organizationId, address: ADDRESS }, (model) =>
    writeArchive(archive, { ...model, purpose: "backup" }, "test"),
  );
  return archive;
}

/** Whether an exported question is an open notice of an import. */
const toldOf = (q: Record<string, unknown>) => q.status === "pending" && (q.payload as { notice?: string }).notice === "imported";
/** What an import changes by design, taken out of both sides. */
function alike(contents: Contents): Contents {
  const of = <K extends Kind>(kind: K) => (contents[kind] ?? []) as Record<string, unknown>[];
  const owner = of("people").find((p) => p.organizationRole === "owner")!;
  // Whoever loads it keeps their own profile and their own sign-in.
  Object.assign(owner, {
    name: "",
    email: "",
    description: "",
    emailVerified: true,
    image: null,
    language: null,
    lastHere: true,
    createdAt: "",
    updatedAt: "",
  });
  contents.accounts = contents.accounts?.filter((a) => a.personId !== owner.id);
  for (const i of of("invitations")) i.expiresAt = "";
  // Each install has its own platform skill.
  for (const s of of("skills")) if (s.builtIn) s.description = "";
  for (const a of of("audit") as { action: string | { earlier: string }; details: object }[])
    if (typeof a.action !== "string") Object.assign(a, { details: { ...a.details, action: a.action.earlier }, action: "audit.earlier" });
  contents.audit = contents.audit?.filter((a) => !["workspace.imported", "workspace.invited"].includes(a.action as string));
  // An access token issued in a browser's session died with it; a refresh token outlives it.
  contents.accessTokens = contents.accessTokens?.filter((t) => !t.inSession && t.connectionId !== null);
  for (const t of of("refreshTokens")) t.inSession = false;
  // Its members are told of each import, by a notice that hangs on the workspace's spending of no period.
  contents.questions = contents.questions?.filter((q) => !toldOf(q));
  contents.spending = contents.spending?.filter((s) => s.scope !== "workspace" || s.period !== null);
  return contents;
}

/** Every thing of one side the other hasn't, by its kind. */
async function differences(first: MemoryArchive, second: MemoryArchive) {
  const [before, after] = [said(alike(await contentsOf(first))), said(alike(await contentsOf(second)))];
  // A file of a skill and of its plugin is one in the archive, and one of each in the database.
  for (const side of [before, after]) side.files = [...new Set(side.files)];
  const found: Partial<Record<Kind, { lost: string[]; made: string[] }>> = {};
  for (const kind of Object.keys({ ...before, ...after }) as Kind[]) {
    const [x, y] = [before[kind] ?? [], after[kind] ?? []];
    if (x.join("\n") !== y.join("\n")) found[kind] = { lost: x.filter((t) => !y.includes(t)), made: y.filter((t) => !x.includes(t)) };
  }
  return found;
}
const load = async (at: Owner, archive: MemoryArchive) => {
  await confirmed(at);
  await upload(at, await sealed(archive));
  return accepted(await run({ ...at, gitFileUrls: true } as Owner));
};
const mended = (at: Owner) => at.db.execute(sql`drop function if exists fail_import() cascade`).then(() => {});
/** Has the database refuse the last kind of record an import writes, until `mended`. */
async function failing(at: Owner) {
  onTestFinished(() => mended(at));
  await at.db.execute(sql`create function fail_import() returns trigger language plpgsql as $$ begin raise exception 'injected'; end $$`);
  await at.db.execute(sql`create trigger fail_import before insert on attachments for each row execute function fail_import()`);
}
const people = (done: Awaited<ReturnType<typeof load>>) => done.people.listed;
/** The rows of these tables as one text each. */
const rowsOf = async (at: Owner, ...names: string[]) => {
  const held = await everything(at);
  return Object.fromEntries(names.map((name) => [name, held[name]]));
};
/** What an import may never change of who is here already. */
const IDENTITY = ["user", "account", "push_keys", "push_subscriptions", "oauth_client", "oauth_refresh_token", "oauth_access_token"];
/** The tables a text is in. */
async function tablesWith(at: Owner, text: string): Promise<string[]> {
  const found: string[] = [];
  for (const table of Object.values(db)) {
    if (!is(table, PgTable)) continue;
    const { rows } = (await at.db.execute(sql`select 1 from ${table} t where t::text like ${`%${text}%`} limit 1`)) as unknown as { rows: unknown[] };
    if (rows.length > 0) found.push(getTableName(table));
  }
  return found;
}
const filesIn = async (at: Owner) =>
  (await readdir(at.filesDir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));

const PRIVATE = "only-bob-may-read-this";
/** What Bob keeps to himself, marked: a chat, with a Job it consulted, a memory and a page. */
function marked(given: Setup & History) {
  for (const m of given.messages) if (m.jobId === "j1" || m.jobId === "j3") m.text = `${PRIVATE} ${typeof m.text === "string" ? m.text : ""}`;
  given.privateMemories[0]!.body = PRIVATE;
  given.revisions = given.revisions.map((r) => (r.memoryId === "pm1" ? { ...r, body: PRIVATE } : r));
  given.ownPages[0]!.title = PRIVATE;
}
/** An install whose organization has another workspace. */
async function withOthers(): Promise<Owner> {
  const at = await setUp();
  await secondWorkspace(at);
  return at;
}

test("a workspace loaded where nothing else is comes back whole: every record says what it said, its people sign in and its runner reconnects as before", async () => {
  const at = answering(await setUp());
  const password = await (await at.auth.$context).password.hash("bob's own password");
  const token = "a runner's token";
  const first = await fixture((given) => {
    for (const a of given.accounts) if (a.providerId === "credential") a.password = password;
    for (const s of given.secrets) if (s.field === "runnerTokenHash") s.value = createHash("sha256").update(token).digest("hex");
  });
  const done = await load(at, first);
  if (process.env.SHOW_DONE) console.info(JSON.stringify(done, null, 1));
  expect(await differences(first, await exported(at))).toEqual({});
  expect(done).toMatchObject({
    ...{ signInAgain: { tools: { listed: [] }, apps: { listed: [] } }, turnNotificationsOn: 0, stopOldSide: false },
    runners: { listed: [{ name: "Office machine", reconnects: true, command: null }], more: 0 },
    repairs: { listed: [{ key: "import.repair.action", values: { action: "job.retired" } }], more: 0 },
  });
  expect(people(done)).toEqual([
    { name: "Bob Example", email: "bob@example.com", is: "complete" },
    { name: "eve@example.com", email: "eve@example.com", is: "invited", link: expect.stringMatching(`^${ADDRESS}/invitation#[\\w-]{43}$`), held: NONE },
  ]);
  const signedIn = await at.auth.api.signInEmail({ body: { email: "bob@example.com", password: "bob's own password" } });
  const [bob] = await at.db.select().from(db.user).where(eq(db.user.email, "bob@example.com"));
  expect(signedIn.user.id).toBe(bob!.id);
  // Its token opens the runner of this workspace.
  const [runner] = await at.db.select().from(db.runners);
  expect(await findRunnerByToken(at.db, token)).toMatchObject({ id: runner!.id, workspaceId: at.workspaceId });

  // A step on a person's own subscription is granted under the id their runner enrolled it by, whatever its id is here.
  const [enrollment] = await at.db.select().from(db.subscriptionEnrollments).where(eq(db.subscriptionEnrollments.enrolledAs, "enr_1"));
  expect(enrollment!.id).not.toBe("enr_1");
  const steps = await at.db.select().from(db.stepRuns);
  const step = steps.find((s) => s.placement?.kind === "personal")!;
  expect(step.placement).toMatchObject({ enrollmentId: enrollment!.id, actorId: at.ownerId });
  const audited: string[] = [];
  const issued = await issueGrant(at.db, step.id, async (_, grant) => void audited.push(grant.enrollmentId));
  expect(issued).toMatchObject({ grant: { enrollmentId: "enr_1" } });
  expect(audited).toEqual([enrollment!.id]);
  // The file is gone from the store, and what is there is the workspace's.
  expect(await at.db.select().from(db.importParts)).toEqual([]);
  expect(await filesIn(at)).toHaveLength((await at.db.select().from(db.attachments)).length);
});

test("the same file where another workspace is makes no account: its people are invited with their roles, what is private to one is held, and what they made is the owner's", async () => {
  const at = await withOthers();
  await confirmed(at);
  const before = await rowsOf(at, ...IDENTITY);
  const done = await load(at, await fixture(marked));
  if (process.env.SHOW_DONE) console.info(JSON.stringify(done, null, 1));
  expect(await rowsOf(at, ...IDENTITY)).toEqual(before);
  expect((await at.db.select().from(db.notificationSettings)).map((s) => s.userId)).toEqual([at.ownerId]);
  expect(people(done)).toEqual([
    {
      ...{ name: "Bob Example", email: "bob@example.com", is: "invited", link: expect.stringMatching(/^https:\/\/dispand\.test\/invitation#[\w-]{43}$/) },
      held: { conversations: 2, memories: 1, pages: 1 },
    },
    { name: "eve@example.com", email: "eve@example.com", is: "invited", link: expect.any(String), held: NONE },
  ]);
  const members = await at.db.select().from(db.workspaceMembers).where(eq(db.workspaceMembers.workspaceId, at.workspaceId));
  expect(members.map((m) => m.userId)).toEqual([at.ownerId]);
  const invited = await at.db.select().from(db.workspaceInvitations);
  expect(invited.map(({ email, role }) => ({ email, role })).toSorted((a, b) => a.email.localeCompare(b.email))).toEqual([
    { email: "bob@example.com", role: "member" },
    { email: "eve@example.com", role: "member" },
  ]);

  // What Bob keeps to himself is nowhere a procedure reads: held, by his address.
  expect(await tablesWith(at, PRIVATE)).toEqual(["held_records"]);
  const held = await at.db.select().from(db.heldRecords);
  expect(new Set(held.map((h) => h.email))).toEqual(new Set(["bob@example.com"]));
  const kinds = new Set(held.map((h) => h.kind));
  for (const kind of [
    "jobs",
    "steps",
    "messages",
    "sessions",
    "transcript",
    "files",
    "privateMemories",
    "revisions",
    "ownPages",
    "widgets",
    "enrollments",
    "authored",
  ])
    expect(kinds, kind).toContain(kind);
  const seen = JSON.stringify([
    await call(router.jobs.list, {}, { context: at }),
    await call(router.pages.list, undefined as never, { context: at }),
    await call(router.organization.directory, undefined, { context: at }),
  ]);
  expect(seen).not.toContain(PRIVATE);
  for (const { recordId } of held.filter((h) => h.kind === "jobs"))
    await expect(call(router.jobs.get, { id: recordId! }, { context: at })).rejects.toMatchObject({ code: "NOT_FOUND" });
  for (const { recordId } of held.filter((h) => h.kind === "files")) {
    expect(await openAttachment(at.db, at.files, at.ownerId, recordId!)).toBeNull();
    // Past a day, the sweep still leaves it: Bob's own picture waits for him.
    await sweepAttachments(at.db, at.files, new Date(Date.now() + 3 * 24 * 3600_000));
    expect(await at.db.select().from(db.attachments).where(eq(db.attachments.id, recordId!))).toHaveLength(1);
  }

  // What Bob made for everyone is the owner's, and it is kept that he did.
  const [row] = await at.db.select().from(db.rows);
  expect(row!.ownerId).toBe(at.ownerId);
  const authored = held.filter((h) => h.kind === "authored").map((h) => h.record as { kind: string; at: string; ids: string[] });
  expect(authored).toContainEqual({ kind: "rows", at: "ownerId", ids: [row!.id] });
  // No key names anyone but who is here.
  expect(new Set((await at.db.select().from(db.user)).map((u) => u.id))).toEqual(new Set([at.ownerId]));

  // An install's retention removes what was held of a conversation, and later the rest that is private.
  const days = (n: number) => new Date(Date.now() + n * 24 * 3600_000);
  await sweepContent(at.db, days(89));
  expect(await at.db.select().from(db.heldRecords)).toHaveLength(held.length - held.filter((h) => h.conversationId && h.since < days(-1)).length);
  await sweepContent(at.db, days(91));
  expect(new Set((await at.db.select().from(db.heldRecords)).map((h) => h.kind))).toEqual(new Set(["authored"]));
});

test("someone who has an account here keeps it as it is, and has their membership and their things from the file, wherever it is loaded", async () => {
  for (const others of [false, true]) {
    const at = others ? await withOthers() : await setUp();
    await at.db.insert(db.user).values({ id: "bob", name: "Robert", email: "bob@example.com", description: "His own words" });
    await at.db.insert(db.account).values({ id: "acct_bob", userId: "bob", accountId: "bob", providerId: "credential", password: "his own hash" });
    const before = await rowsOf(at, "user", "account");
    const reviewed = await (async () => {
      await confirmed(at);
      await upload(at, await sealed(await fixture(marked)));
      return accepted(await review(at));
    })();
    expect(reviewed.accounts).toMatchObject({ rule: others ? "shared" : "alone", here: { listed: ["bob@example.com"], more: 0 } });
    const done = accepted(await run({ ...at, gitFileUrls: true } as Owner));
    expect(await rowsOf(at, "user", "account")).toEqual(before);
    expect(people(done)).toContainEqual({ name: "Bob Example", email: "bob@example.com", is: "here" });
    const of = and(eq(db.workspaceMembers.workspaceId, at.workspaceId), eq(db.workspaceMembers.userId, "bob"));
    expect(await at.db.select().from(db.workspaceMembers).where(of)).toMatchObject([{ role: "member" }]);
    expect(await at.db.select().from(db.heldRecords)).toEqual([]);
    expect(await at.db.select().from(db.memories).where(eq(db.memories.personId, "bob"))).toMatchObject([{ body: PRIVATE }]);
    expect(await at.db.select().from(db.pages).where(eq(db.pages.ownerId, "bob"))).toMatchObject([{ title: PRIVATE }]);
    // The one who loads it still can't read it.
    expect(JSON.stringify(await call(router.jobs.list, {}, { context: at }))).not.toContain(PRIVATE);
  }
});

test("a write that fails halfway leaves the workspace, the accounts and the file store as they were, and the file to load again", async () => {
  const at = await setUp();
  await confirmed(at);
  await upload(at, await sealed(await fixture()));
  const [before, files] = [await everything(at), await filesIn(at)];
  // At its last kind of record: everything else was written by then, the files included.
  const put = vi.spyOn(at.files, "put");
  await failing(at);
  await expect(run({ ...at, gitFileUrls: true } as Owner)).rejects.toThrow();
  expect(put).toHaveBeenCalledTimes(2);
  expect(await everything(at)).toEqual(before);
  expect(await filesIn(at)).toEqual(files);
  await mended(at);
  accepted(await run({ ...at, gitFileUrls: true } as Owner));
});

test("an install takes the file's notification keys only when it is alone and answers at the file's address: with another workspace of its organization it keeps its own, and says to turn notifications on again", async () => {
  const file = await fixture();
  const [given] = history().pushKeys;
  const alone = answering(await setUp());
  await vapidKeys(alone.db, alone.secrets);
  const here = await load(alone, file);
  expect(await vapidKeys(alone.db, alone.secrets)).toEqual({ publicKey: given!.publicKey, privateKey: given!.privateKey });
  expect(here.turnNotificationsOn).toBe(0);
  const [browser] = await alone.db.select().from(db.pushSubscriptions);
  expect(JSON.parse(alone.secrets.open(browser!.keys, subscriptionKeysAad(browser!.endpoint)))).toEqual(history().pushSubscriptions[0]!.keys);

  for (const install of [async () => answering(await withOthers()), setUp]) {
    const at = await install();
    const own = await vapidKeys(at.db, at.secrets);
    const done = await load(at, file);
    expect(await vapidKeys(at.db, at.secrets)).toEqual(own);
    expect(done.turnNotificationsOn).toBe(1);
    expect(done.repairs.listed).toContainEqual({ key: "archive.repair.notifications", values: { item: "pb1" } });
    expect(await at.db.select().from(db.pushSubscriptions)).toEqual([]);
    // Nor do the apps connected there go on.
    expect(done.signInAgain.apps.listed.length).toBeGreaterThan(0);
    expect(await at.db.select().from(db.oauthRefreshToken)).toEqual([]);
    expect((await at.db.select().from(db.connectorGrants)).every((g) => g.endedAt !== null)).toBe(true);
  }
});

test("another organization's owner, a plain member of this one, can do nothing with its imports: each procedure answers as for none, and nothing is read or changed", async () => {
  const at = await setUp();
  await confirmed(at);
  const bytes = await sealed(await fixture());
  await upload(at, bytes);
  // Mia owns an organization with an empty workspace of its own, and is a member of this one's.
  const mia = await personContext(at, "mia", "member");
  await at.db.execute(sql`alter table workspaces disable trigger workspaces_limit`);
  onTestFinished(() => at.db.execute(sql`alter table workspaces enable trigger workspaces_limit`).then(() => {}));
  await at.db.insert(db.organizations).values({ id: "org_mia", name: "Mia's" });
  await at.db.insert(db.organizationMembers).values({ organizationId: "org_mia", userId: "mia", role: "owner" });
  await at.db.insert(db.workspaces).values({ id: "ws_mia", name: "Hers", organizationId: "org_mia" });
  // She confirmed who she is, as the owner of hers.
  const hers = { ...at, ownerId: "mia", headers: naming(mia.headers, { organizationId: "org_mia", workspaceId: "ws_mia" }) } as Owner;
  await call(router.organization.confirm, { password: "mia's password" }, { context: hers });
  const before = await everything(at);
  const files = await filesIn(at);
  const read = vi.spyOn(at.files, "read");
  const { workspaceId } = at;
  // Named as this organization's, and as her own with this one's workspace.
  for (const organizationId of [at.organizationId, "org_mia"]) {
    const context = { ...at, ownerId: "mia", headers: naming(mia.headers, { organizationId, workspaceId }) } as Owner;
    const asked: [string, () => Promise<unknown>][] = [
      ["status", () => call(router.organization.importStatus, { workspaceId }, { context })],
      ["part", () => send(context, 0, bytes)],
      ["next part", () => send(context, bytes.length, bytes)],
      ["discard", () => call(router.organization.importDiscard, { workspaceId }, { context })],
      ["review", () => review(context)],
      ["run", () => run(context)],
    ];
    for (const [what, ask] of asked) {
      await expect(ask(), `${organizationId} ${what}`).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
  }
  expect(read).not.toHaveBeenCalled();
  expect(await everything(at)).toEqual(before);
  expect(await filesIn(at)).toEqual(files);
});

test("a copy loaded into the workspace it was moved from takes its place, and releases it", async () => {
  const at = answering(await setUp());
  await load(at, await fixture());
  await setHeld(at, true);
  await at.db.transaction(async (tx) => {
    await pastHold(tx, "mark", at.workspaceId);
    await tx.update(db.workspaces).set({ exportedAt: new Date() }).where(eq(db.workspaces.id, at.workspaceId));
  });
  const copy = await exported(at);
  const [runner] = await at.db.select().from(db.runners);
  const disconnect = vi.spyOn(at.hub, "disconnect");
  const done = await load(at, copy);
  expect(await differences(copy, await exported(at))).toEqual({});
  const [workspace] = await at.db.select().from(db.workspaces);
  expect(workspace).toMatchObject({ id: at.workspaceId, name: "Acme", heldAt: null, exportedAt: null });
  // Its machine connects again, as the runner it is now.
  expect(disconnect).toHaveBeenCalledWith(runner!.id);
  expect(done.runners.listed).toMatchObject([{ reconnects: true }]);
  expect(await filesIn(at)).toHaveLength((await at.db.select().from(db.attachments)).length);
  // Bob, who was made here by the first, has an account now.
  expect(people(done)).toContainEqual({ name: "Bob Example", email: "bob@example.com", is: "here" });
});

test("a second copy beside the first, which kept working at another address, says what each machine runs, and leaves the first its runner and its webhook", async () => {
  const at = await withOthers();
  const file = await fixture();
  const first = await load(at, file);
  expect(first).toMatchObject({ stopOldSide: true, signInAgain: { tools: { listed: ["Calendar"] } } });
  expect(first.runners.listed).toEqual([
    { name: "Office machine", reconnects: false, command: expect.stringContaining("dispand-runner pair --server https://dispand.test") },
  ]);
  const second = { ...at, workspaceId: "ws_b", headers: naming(at.headers, { organizationId: at.organizationId, workspaceId: "ws_b" }) } as Owner;
  const { repairs } = await load(second, file);
  expect(repairs.listed).toContainEqual({ key: "import.repair.runner", values: { name: "Office machine" } });
  expect(repairs.listed).toContainEqual({ key: "import.repair.webhook", values: { name: "tr6" } });
  const runners = await at.db.select().from(db.runners);
  expect(runners.map((r) => [r.workspaceId, r.tokenHash !== null]).toSorted()).toEqual(
    [
      [at.workspaceId, true],
      ["ws_b", false],
    ].toSorted(),
  );
});

test("a runner's reports of a subscription's plan limits are kept and shown after an import, and after a second one, by the id it enrolled it by", async () => {
  const at = answering(await setUp());
  const token = "a-runners-token";
  const file = await fixture((given) => {
    for (const s of given.secrets) if (s.field === "runnerTokenHash") s.value = createHash("sha256").update(token).digest("hex");
  });
  const server = createServer();
  server.on("upgrade", (req, socket, head) => upgradeRunner(req, socket, head, async () => at.hub));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/runner/ws`;
  /** The runner, as its machine has it, reports `usedPercent`; what its subscriber then sees. */
  const reports = async (usedPercent: number) => {
    const runner = new WebSocket(url, { headers: { authorization: `Bearer ${token}`, "dispand-protocol": String(PROTOCOL_VERSION) } });
    await once(runner, "open");
    const window = { minutes: 300, usedPercent, resetsAt: Date.now() + 3600_000 };
    runner.send(JSON.stringify({ type: "plan.limits", harness: "claude-code", limits: { windows: [window], reached: false }, enrollmentId: "enr_1" }));
    const shown = async () =>
      (await call(router.spending.mine, { from: "2026-01-01", to: "2026-01-31" }, { context: at })).enrollments
        .filter((e) => e.live)
        .map((e) => [e.enrollmentId, e.limits?.windows]);
    const enrolled = await at.db.select().from(db.subscriptionEnrollments).where(eq(db.subscriptionEnrollments.userId, at.ownerId));
    expect(enrolled).toMatchObject([{ enrolledAs: "enr_1", harness: "claude-code" }]);
    expect(enrolled[0]!.id).not.toBe("enr_1");
    await vi.waitFor(async () => expect(await shown()).toEqual([[enrolled[0]!.id, [expect.objectContaining({ minutes: 300, usedPercent })]]]));
    const gone = once(runner, "close");
    runner.terminate();
    await gone;
    return enrolled[0]!.id;
  };
  await load(at, file);
  const first = await reports(41);

  // Moved again, with the id its runner still knows it by.
  await setHeld(at, true);
  await at.db.transaction(async (tx) => {
    await pastHold(tx, "mark", at.workspaceId);
    await tx.update(db.workspaces).set({ exportedAt: new Date() }).where(eq(db.workspaces.id, at.workspaceId));
  });
  await load(at, await exported(at));
  expect(await reports(57)).not.toBe(first);
});

test("everyone who is in the workspace once it is loaded is told in their Inbox, each their own, and nobody still to join", async () => {
  const at = await withOthers();
  await at.db.insert(db.user).values({ id: "bob", name: "Robert", email: "bob@example.com" });
  await load(at, await fixture());
  const told = await at.db
    .select()
    .from(db.questions)
    .where(and(sql`${db.questions.payload}->>'notice' = 'imported'`, eq(db.questions.status, "pending")));
  expect(told.map((q) => q.addresseeId).toSorted()).toEqual([at.ownerId, "bob"].toSorted());
  const notices = await call(router.questions.notices, { status: "pending" }, { context: at });
  const [mine, ...others] = notices.filter((n) => n.notice.notice === "imported");
  expect(others).toEqual([]);
  expect(mine!.notice).toEqual({ kind: "notice", notice: "imported", by: "Ada", workspace: "Acme", at: expect.any(String) });
  await expect(call(router.questions.acknowledge, { questionId: told.find((q) => q.addresseeId === "bob")!.id }, { context: at })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await call(router.questions.acknowledge, { questionId: mine!.id }, { context: at });
  // An export has it, as any other notice.
  const { questions } = await contentsOf(await exported(at));
  expect(questions!.filter((q) => (q.payload as { notice?: string }).notice === "imported")).toHaveLength(3);
});

// Two connections at once: PGlite has one.
test.skipIf(!onPostgres)("a workspace made here as the file is loaded stops it: no account is made on an install that holds another by then", async () => {
  const at = await setUp();
  await confirmed(at);
  await upload(at, await sealed(await fixture()));
  const put = at.files.put.bind(at.files);
  vi.spyOn(at.files, "put").mockImplementationOnce(async (...file) => {
    await secondWorkspace(at);
    await put(...file);
  });
  const files = await filesIn(at);
  await expect(run({ ...at, gitFileUrls: true } as Owner)).rejects.toMatchObject({ code: "CONFLICT", data: { key: "import.changed" } });
  expect((await at.db.select().from(db.user)).map((u) => u.id)).toEqual([at.ownerId]);
  expect(await filesIn(at)).toEqual(files);
  // Asked again, it goes by what the install is now.
  expect(people(accepted(await run({ ...at, gitFileUrls: true } as Owner)))).toMatchObject([{ is: "invited" }, { is: "invited" }]);
});

// A login of PostgreSQL's: PGlite has one.
test.skipIf(!onPostgres)("a database login without the right to create temporary tables loads one", async () => {
  const at = await setUp();
  const [{ name } = { name: "" }] = ((await at.db.execute(sql`select current_database() as name`)) as unknown as { rows: { name: string }[] }).rows;
  const role = `import_${name}`;
  const asOwner = (text: string) => at.db.execute(sql.raw(text));
  const drop = async () => {
    await asOwner(`grant temporary on database "${name}" to public`);
    await asOwner(`do $$ begin if exists (select 1 from pg_roles where rolname = '${role}') then drop owned by "${role}"; drop role "${role}"; end if; end $$`);
  };
  await drop();
  await asOwner(`create role "${role}" login password 'app'`);
  await asOwner(`revoke temporary on database "${name}" from public`);
  await asOwner(`grant select, insert, update, delete on all tables in schema public to "${role}"`);
  await asOwner(`grant usage on all sequences in schema public to "${role}"`);
  const url = Object.assign(new URL(process.env.DISPAND_TEST_DATABASE_URL!), { pathname: `/${name}`, username: role, password: "app" });
  const login = await openDb(url.toString());
  onTestFinished(async () => {
    await closeDb(login);
    await drop();
  });
  await expect(login.execute(sql`create temporary table none (id text)`)).rejects.toThrow();
  const file = await fixture();
  // Better Auth's tables on a login of their own: the accounts it made there first go with a write that fails.
  const apart = { ...at, db: login } as Owner;
  await confirmed(at);
  await upload(apart, await sealed(file));
  const before = await everything(at);
  await failing(at);
  await expect(run({ ...apart, gitFileUrls: true } as Owner)).rejects.toThrow();
  expect(await everything(at)).toEqual(before);
  await mended(at);
  const done = accepted(await run({ ...at, db: login, authDb: login, gitFileUrls: true } as Owner));
  expect(done.counts).toMatchObject({ people: setup().people.length });
  expect(await at.db.select().from(db.workspaceMembers)).toHaveLength(2);
});
