// @module-tag long-running
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { call } from "@orpc/server";
import { and, eq, getTableName, is, isNotNull, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { expect, onTestFinished, test, vi } from "vitest";
import { contentDigest } from "@dispand/runner-protocol/digest";
import { history, NOTES, setup } from "../archive/test-fixture.ts";
import { all, editManifest } from "../archive/test-support.ts";
import { readNewTexts } from "../data/file-text.ts";
import { openAttachment, sweepAttachments } from "../data/files.ts";
import { closeDb, openDb } from "../db/client.ts";
import * as db from "../db/schema.ts";
import { subscriptionKeysAad, vapidKeys } from "../push/keys.ts";
import { sweepContent } from "../retention/sweep.ts";
import { router } from "../rpc/router.ts";
import { OWNER_AWAY } from "../tools/effects.ts";
import { issueGrant } from "../runners/grants.ts";
import { findRunnerByToken } from "../runners/pairing.ts";
import { confirmEnrollment, reportedSubscriptions } from "../runners/subscriptions.ts";
import { reEnroll } from "../engine/re-enroll.ts";
import { cookiesOf, personContext, secondWorkspace, setHeld, totpCode } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { pastHold } from "../workspace/hold.ts";
import {
  accepted,
  confirmed,
  everything,
  fixture,
  load,
  marked,
  naming,
  type Owner,
  PASSPHRASE,
  PRIVATE,
  review,
  run,
  sealed,
  send,
  setUp,
  upload,
  withOthers,
} from "./test-support.ts";
import { ADDRESS, contentsOf, differences, exported } from "./test-support-compare.ts";

const NONE = { conversations: 0, memories: 0, pages: 0 };
/** `at`, whose install answers at the file's address. */
const answering = (at: Owner): Owner => ({ ...at, auth: { ...at.auth, options: { ...at.auth.options, baseURL: ADDRESS } } });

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

test("a workspace loaded where nothing else is comes back whole: every record says what it said, its people sign in and its runner reconnects as before", async () => {
  const at = answering(await setUp());
  const password = await (await at.auth.$context).password.hash("bob's own password");
  const token = "a runner's token";
  const first = await fixture((given) => {
    // His password alone signs him in here: his second factor has a test of its own.
    for (const a of given.accounts) if (a.providerId === "credential") Object.assign(a, { password, twoFactor: null });
    for (const s of given.secrets) if (s.field === "runnerTokenHash") s.value = createHash("sha256").update(token).digest("hex");
    // Signed in where it comes from, which doesn't sign it in here.
    for (const e of given.enrollments) e.signInNeeded = false;
    // Open page requests stayed where it was made: the file says how many.
    Object.assign(given, { pageRequestsLeft: 2 });
  });
  const done = await load(at, first);
  if (process.env.SHOW_DONE) console.info(JSON.stringify(done, null, 1));
  // An app's used proofs of itself stay behind: a copy no longer carries them, and an older file's are read and dropped.
  const changed = await differences(first, await exported(at));
  expect(changed).toEqual({ assertions: { lost: [expect.any(String)], made: [] } });
  // A call whose outcome nobody knew is declined by nobody: nothing makes it again by itself, and its agent can lift that.
  const effects = await at.db.select({ action: db.toolEffects.action, state: db.toolEffects.state, settledBy: db.toolEffects.settledBy }).from(db.toolEffects);
  expect(effects.filter((e) => e.action === "create_issue")).toEqual([{ action: "create_issue", state: "declined", settledBy: "nobody" }]);
  expect(effects.filter((e) => e.state === "happened")).toEqual([{ action: "send", state: "happened", settledBy: expect.stringMatching(/./) }]);
  expect(done).toMatchObject({
    ...{ signInAgain: { tools: { listed: [] }, apps: { listed: [] } }, turnNotificationsOn: 0, stopOldSide: false },
    tokens: { listed: [{ person: "Ada Example", name: "Monthly report" }], more: 0 },
    runners: { listed: [{ name: "Office machine", reconnects: true, command: null }], more: 0 },
    repairs: {
      listed: [
        { key: "import.repair.action", values: { action: "job.retired" } },
        { key: "import.repair.pageRequests", values: { count: 2 } },
      ],
      more: 0,
    },
  });
  // Each row keeps its version and each change the version it wrote (the export above compares them), and the next write numbers above them.
  const { rows: sequence } = (await at.db.execute(sql`select nextval('rows_version_seq')::int as next`)) as unknown as { rows: { next: number }[] };
  expect(sequence[0]!.next).toBeGreaterThan(7);
  expect(people(done)).toEqual([
    { name: "Bob Example", email: "bob@example.com", is: "complete" },
    {
      name: "eve@example.com",
      email: "eve@example.com",
      is: "invited",
      link: expect.stringMatching(`^${ADDRESS}/invitation#[\\w-]{43}$`),
      emailed: false,
      held: NONE,
    },
  ]);
  // A page's approvals stay as they were given, the same code and powers, approved by whoever approved them.
  const approved = await at.db.select().from(db.pageVersions).where(eq(db.pageVersions.version, 1));
  expect(approved).toMatchObject([{ approvedBy: at.ownerId, powers: { read: "all", createTables: true, switchTriggers: { triggers: [expect.any(String)] } } }]);
  const signedIn = await at.auth.api.signInEmail({ body: { email: "bob@example.com", password: "bob's own password" } });
  const [bob] = await at.db.select().from(db.user).where(eq(db.user.email, "bob@example.com"));
  expect(signedIn.user.id).toBe(bob!.id);
  // Its token opens the runner of this workspace.
  const [runner] = await at.db.select().from(db.runners);
  expect(await findRunnerByToken(at.db, token)).toMatchObject({ id: runner!.id, workspaceId: at.workspaceId });

  // A step on a person's own subscription waits for them to enroll it again: the file's is signed in to nothing here.
  const enrolled = await at.db.select().from(db.subscriptionEnrollments);
  expect(enrolled).toMatchObject([
    { enrolledAs: null, signInNeeded: true },
    { enrolledAs: null, signInNeeded: true },
  ]);
  expect(done.signInAgain.subscriptions).toEqual({
    listed: [
      { person: "Ada Example", harness: "claude-code" },
      { person: "Bob Example", harness: "codex" },
    ],
    more: 0,
  });
  const steps = await at.db.select().from(db.stepRuns);
  const step = steps.find((s) => s.placement?.kind === "personal")!;
  expect(enrolled.map((e) => e.id)).toContain((step.placement as { enrollmentId: string }).enrollmentId);
  expect(await issueGrant(at.db, step.id, async () => {})).toEqual({ paused: "signin" });
  // The file is gone from the store, and what is there is the workspace's.
  expect(await at.db.select().from(db.importParts)).toEqual([]);
  expect(await filesIn(at)).toHaveLength((await at.db.select().from(db.attachments)).length);
  // A table's files have no text yet: the pass that reads every file without one reads them here.
  const tableFiles = (await at.db.select().from(db.attachments).where(isNotNull(db.attachments.tableId))).map((a) => a.id);
  expect(tableFiles.length).toBeGreaterThan(0);
  expect(await at.db.select().from(db.attachmentTexts)).toEqual([]);
  await readNewTexts(at.db, at.files);
  expect((await at.db.select().from(db.attachmentTexts)).map((t) => t.attachmentId).sort()).toEqual(tableFiles.sort());
});

test("a private account's call stays private with its person gone before the export: loaded as told to nobody, and written so again", async () => {
  const at = answering(await setUp());
  const first = await fixture((given) => {
    for (const e of given.toolEffects) if (e.personal) e.personId = null;
  });
  await load(at, first);
  const effects = await at.db.select({ action: db.toolEffects.action, ownUserId: db.toolEffects.ownUserId }).from(db.toolEffects);
  expect(effects.filter((e) => e.action === "create_issue")).toEqual([{ action: "create_issue", ownUserId: OWNER_AWAY }]);
  expect(effects.filter((e) => e.action !== "create_issue").every((e) => e.ownUserId === null)).toBe(true);
  expect(await differences(first, await exported(at))).toEqual({ assertions: { lost: [expect.any(String)], made: [] } });
});

test("a page keeps its owner and who opens it: a built one made private, and a page of widgets the workspace's after its person was deleted", async () => {
  const at = answering(await setUp());
  const first = await fixture((given) => {
    Object.assign(given.pages[0]!, { ownerId: "p2", access: "private" });
    given.ownPages.push({ id: "op2", ownerId: null, access: "workspace", title: "Everyone's", createdAt: given.ownPages[0]!.createdAt });
  });
  await load(at, first);
  const [bob] = await at.db.select().from(db.user).where(eq(db.user.email, "bob@example.com"));
  const pages = await at.db.select({ title: db.pages.title, ownerId: db.pages.ownerId, access: db.pages.access }).from(db.pages);
  expect(pages.toSorted((a, b) => a.title.localeCompare(b.title))).toEqual([
    { title: "Companies", ownerId: bob!.id, access: "private" },
    { title: "Everyone's", ownerId: null, access: "workspace" },
    { title: "Mine", ownerId: bob!.id, access: "private" },
  ]);
  expect(await differences(first, await exported(at))).toEqual({ assertions: { lost: [expect.any(String)], made: [] } });
});

test("a deleted Private workflow comes back Private, its owner's alone", async () => {
  const at = answering(await setUp());
  const first = await fixture((given) => Object.assign(given.deletedWorkflows[0]!, { ownerId: "p2", access: "private" }));
  await load(at, first);
  const [bob] = await at.db.select().from(db.user).where(eq(db.user.email, "bob@example.com"));
  const gone = await at.db.select({ ownerId: db.workflows.ownerId, access: db.workflows.access }).from(db.workflows).where(isNotNull(db.workflows.archivedAt));
  expect(gone).toEqual([{ ownerId: bob!.id, access: "private" }]);
  expect(await differences(first, await exported(at))).toEqual({ assertions: { lost: [expect.any(String)], made: [] } });
});

test("where nothing else is, a complete account that had two-factor on keeps it: its password alone doesn't sign in, its code does", async () => {
  const at = answering(await setUp());
  const password = await (await at.auth.$context).password.hash("bob's own password");
  // An authenticator's secret as Better Auth reads one given in base32.
  const secret = "JBSWY3DPEHPK3PXP";
  const done = await load(
    at,
    await fixture((given) => {
      for (const a of given.accounts)
        if (a.providerId === "credential") Object.assign(a, { password, twoFactor: { secret: `base32:${secret}`, backupCodes: "[]", verified: true } });
    }),
  );
  expect(people(done)).toContainEqual({ name: "Bob Example", email: "bob@example.com", is: "complete" });
  const [bob] = await at.db.select().from(db.user).where(eq(db.user.email, "bob@example.com"));
  expect(bob!.twoFactorEnabled).toBe(true);
  // Sealed with this install's secret, never as the file had it.
  const [kept] = await at.db.select().from(db.twoFactor).where(eq(db.twoFactor.userId, bob!.id));
  expect(kept!.secret).not.toContain(secret);
  const first = await at.auth.api.signInEmail({ body: { email: "bob@example.com", password: "bob's own password" }, returnHeaders: true });
  expect(first.response).toMatchObject({ twoFactorRedirect: true });
  const pending = new Headers({ cookie: cookiesOf(first.headers) });
  await expect(at.auth.api.verifyTOTP({ headers: pending, body: { code: "000000" } })).rejects.toMatchObject({ statusCode: 401 });
  const signed = await at.auth.api.verifyTOTP({ headers: pending, body: { code: totpCode(`otpauth://totp/Dispand?secret=${secret}`) } });
  expect(signed.user.id).toBe(bob!.id);
});

test("the same file where another workspace is makes no account: its people are invited with their roles, what is private to one is held, and what they made is the owner's", async () => {
  // The install e-mails invitations, on the move's own allowance: one it can't send is said.
  const inviteEmail = vi.fn(async ({ email }: { email: string }, _allowance?: "inviter" | "move") =>
    email === "bob@example.com" ? ("sent" as const) : ("limited" as const),
  );
  const at = Object.assign(await withOthers(), { inviteEmail });
  await confirmed(at);
  // Bob, a member, has an invitation a page made waiting too: he gets one link, as the member he was, listed once in the review.
  await confirmed(at);
  const before = await rowsOf(at, ...IDENTITY);
  await upload(
    at,
    await sealed(
      await fixture((given) => {
        marked(given);
        given.invitations.push({ ...given.invitations[0]!, id: "in2", email: "bob@example.com", role: "reader", fromPage: true });
      }),
    ),
  );
  const { invitations } = accepted(await review(at)).accounts as { invitations: { listed: string[] } };
  expect(invitations.listed.filter((email) => email === "bob@example.com")).toEqual(["bob@example.com"]);
  const done = accepted(await run({ ...at, gitFileUrls: true } as Owner));
  expect(inviteEmail.mock.calls.map(([invitation, allowance]) => [invitation.email, allowance]).sort()).toEqual([
    ["bob@example.com", "move"],
    ["eve@example.com", "move"],
  ]);
  if (process.env.SHOW_DONE) console.info(JSON.stringify(done, null, 1));
  expect(await rowsOf(at, ...IDENTITY)).toEqual(before);
  expect((await at.db.select().from(db.notificationSettings)).map((s) => s.userId)).toEqual([at.ownerId]);
  expect(people(done)).toEqual([
    {
      ...{ name: "Bob Example", email: "bob@example.com", is: "invited", link: expect.stringMatching(/^https:\/\/dispand\.test\/invitation#[\w-]{43}$/) },
      ...{ emailed: true, held: { conversations: 2, memories: 1, pages: 1 } },
    },
    { name: "eve@example.com", email: "eve@example.com", is: "invited", link: expect.any(String), emailed: false, held: NONE },
  ]);
  const members = await at.db.select().from(db.workspaceMembers).where(eq(db.workspaceMembers.workspaceId, at.workspaceId));
  expect(members.map((m) => m.userId)).toEqual([at.ownerId]);
  const invited = await at.db.select().from(db.workspaceInvitations);
  // Eve's was a page's: still no owner's handoff here.
  expect(invited.map(({ email, role, fromPage }) => ({ email, role, fromPage })).toSorted((a, b) => a.email.localeCompare(b.email))).toEqual([
    { email: "bob@example.com", role: "member", fromPage: false },
    { email: "eve@example.com", role: "member", fromPage: true },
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
  expect(authored).toContainEqual({ kind: "rows", at: "ownerId", by: at.ownerId, ids: [row!.id] });
  // No key names anyone but who is here.
  expect(new Set((await at.db.select().from(db.user)).map((u) => u.id))).toEqual(new Set([at.ownerId]));

  // An install's retention removes what was held of a conversation, and later the rest that is private.
  const days = (n: number) => new Date(Date.now() + n * 24 * 3600_000);
  await sweepContent(at.db, days(89));
  expect(await at.db.select().from(db.heldRecords)).toHaveLength(held.length - held.filter((h) => h.conversationId && h.since < days(-1)).length);
  await sweepContent(at.db, days(91));
  expect(new Set((await at.db.select().from(db.heldRecords)).map((h) => h.kind))).toEqual(new Set(["person", "authored", "named", "off"]));
});

test("on an install that holds nothing else, someone who has an account keeps it as it is, and has their membership and their things from the file", async () => {
  const at = await setUp();
  await at.db.insert(db.user).values({ id: "bob", name: "Robert", email: "bob@example.com", description: "His own words" });
  await at.db.insert(db.account).values({ id: "acct_bob", userId: "bob", accountId: "bob", providerId: "credential", password: "his own hash" });
  const before = await rowsOf(at, "user", "account");
  await confirmed(at);
  await upload(at, await sealed(await fixture(marked)));
  // Nothing tells his from an account the file brings.
  expect(accepted(await review(at)).accounts).toEqual({ rule: "alone", accounts: 1, invitations: { listed: ["eve@example.com"], more: 0 } });
  const done = accepted(await run({ ...at, gitFileUrls: true } as Owner));
  expect(await rowsOf(at, "user", "account")).toEqual(before);
  expect(people(done)).toContainEqual({ name: "Bob Example", email: "bob@example.com", is: "complete" });
  const of = and(eq(db.workspaceMembers.workspaceId, at.workspaceId), eq(db.workspaceMembers.userId, "bob"));
  expect(await at.db.select().from(db.workspaceMembers).where(of)).toMatchObject([{ role: "member" }]);
  expect(await at.db.select().from(db.heldRecords)).toEqual([]);
  expect(await at.db.select().from(db.memories).where(eq(db.memories.personId, "bob"))).toMatchObject([{ body: PRIVATE }]);
  expect(await at.db.select().from(db.pages).where(eq(db.pages.ownerId, "bob"))).toMatchObject([{ title: PRIVATE }]);
  // The one who loads it still can't read it.
  expect(JSON.stringify(await call(router.jobs.list, {}, { context: at }))).not.toContain(PRIVATE);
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

test("a load whose request closed as it wrote commits nothing, and leaves the file to load again", async () => {
  const at = await setUp();
  await confirmed(at);
  await upload(at, await sealed(await fixture()));
  const files = await filesIn(at);
  // Closed at the load's last write, once nothing more is read of the file, which ends a load closed before.
  const closed = new AbortController();
  const transaction = at.db.transaction.bind(at.db);
  const opening = vi.spyOn(at.db, "transaction").mockImplementation((work, config) =>
    transaction((tx) => {
      const update = tx.update.bind(tx);
      vi.spyOn(tx, "update").mockImplementation((table) => {
        const builder = update(table);
        const set = builder.set.bind(builder);
        return Object.assign(builder, { set: (values: Parameters<typeof set>[0]) => ("releasedAt" in values && closed.abort(), set(values)) });
      });
      return work(tx);
    }, config),
  );
  const asked = { workspaceId: at.workspaceId, passphrase: PASSPHRASE };
  await expect(all(await call(router.organization.importRun, asked, { context: { ...at, gitFileUrls: true }, signal: closed.signal }))).rejects.toThrow();
  opening.mockRestore();
  expect(closed.signal.aborted).toBe(true);
  // One load at a time: this one waits for the closed one to end, which took back the files it stored and left the workspace empty and the file there.
  await vi.waitFor(async () => expect(await filesIn(at)).toEqual(files), { timeout: 30_000, interval: 200 });
  accepted(await run({ ...at, gitFileUrls: true } as Owner));
});

// Loads or checks a whole file more than once: past a minute on a CI shard.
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
  const hers = { ...at, ownerId: "mia", headers: naming(mia.headers, { organizationId: "org_mia", workspaceId: "ws_mia" }) };
  await call(router.organization.confirm, { password: "mia's password" }, { context: hers });
  const before = await everything(at);
  const files = await filesIn(at);
  const read = vi.spyOn(at.files, "read");
  const { workspaceId } = at;
  // Named as this organization's, and as her own with this one's workspace.
  for (const organizationId of [at.organizationId, "org_mia"]) {
    const context = { ...at, ownerId: "mia", headers: naming(mia.headers, { organizationId, workspaceId }) };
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
  // Bob, who was made here by the first, keeps the account he has now: as complete as the file's.
  expect(people(done)).toContainEqual({ name: "Bob Example", email: "bob@example.com", is: "complete" });
});

test("a second copy beside the first, which kept working at another address, says what each machine runs, and leaves the first its runner and its webhook", async () => {
  const at = await withOthers();
  const file = await fixture();
  const first = await load(at, file);
  expect(first).toMatchObject({ stopOldSide: true, signInAgain: { tools: { listed: ["Calendar"] } } });
  expect(first.runners.listed).toEqual([
    {
      ...{ id: expect.any(String), name: "Office machine", reconnects: false, again: false },
      command: "docker exec -it dispand-runner dispand-runner move --server https://dispand.test",
    },
  ]);
  const second = { ...at, workspaceId: "ws_b", headers: naming(at.headers, { organizationId: at.organizationId, workspaceId: "ws_b" }) };
  const { repairs, runners: there } = await load(second, file);
  // Its token is the first's here: moving it would take it there.
  expect(there.listed).toMatchObject([
    { reconnects: false, again: true, command: expect.stringContaining("dispand-runner pair --server https://dispand.test") },
  ]);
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

test("a file's own native plugin files never run: with its repository unread, the plugin's native revision loads off and the finish list names it", async () => {
  const at = await setUp();
  const own = [{ path: ".mcp.json", content: NOTES }];
  const file = await fixture((given) => {
    const greeter = given.plugins[0]!;
    if (greeter.source !== "git" || !greeter.native) throw new Error("the fixture's plugin changed");
    // A repository nobody can read, and native files of the file's own, of the very digest it claims was approved.
    greeter.url = pathToFileURL(join(tmpdir(), "dispand-no-such-repository")).href;
    greeter.native = { ...greeter.native, url: null, root: null, digest: contentDigest(own), files: [{ path: ".mcp.json", fileId: "a2" }] };
  });
  const { repairs } = await load(at, file);
  const [plugin] = await at.db.select().from(db.plugins).where(eq(db.plugins.name, "greeter"));
  expect(plugin).toMatchObject({ nativeDigest: null, nativeSha: null, nativeScanDigest: null });
  expect(await at.db.select().from(db.pluginNativeFiles)).toEqual([]);
  expect(repairs.listed).toContainEqual({ key: "import.repair.native", values: { name: "greeter" } });
});

/** The greeter's pin as loaded, and the finish list's word on it, from the fixture with `more` files in its plugin; `format`: of the archive. */
async function loadedPin(format: number | null, more: Record<string, string> = {}) {
  const at = await setUp();
  let digest = "";
  const file = await fixture((given) => {
    const greeter = given.plugins[0]!;
    if (greeter.source !== "git" || !greeter.native) throw new Error("the fixture's plugin changed");
    digest = greeter.native.digest;
  }, more);
  // A format-2 pin names format 2's list, whatever the record says.
  if (format !== null) editManifest(file, (m) => Object.assign(m, { format }));
  const { repairs } = await load(at, file);
  const [plugin] = await at.db.select().from(db.plugins).where(eq(db.plugins.name, "greeter"));
  const files = await at.db.select({ path: db.pluginNativeFiles.path }).from(db.pluginNativeFiles);
  const told = repairs.listed.some((r) => r.key === "import.repair.native");
  return { digest, pinned: plugin!.nativeDigest, files: files.map((f) => f.path).toSorted(), told };
}
const CURSOR = { ".cursor-plugin/plugin.json": JSON.stringify({ name: "greeter" }) };

test("a native pin whose files hold a listed manifest it doesn't name is approved again", async () => {
  const { pinned, files, told } = await loadedPin(2, CURSOR);
  expect({ pinned, files, told }).toEqual({ pinned: null, files: [], told: true });
});

test("a native pin whose files hold only the listed manifests it names stays approved", async () => {
  const { digest, pinned, files, told } = await loadedPin(2);
  expect({ pinned, told }).toEqual({ pinned: digest, told: false });
  expect(files).toContain(".claude-plugin/plugin.json");
});

test("a native pin of format 3 names every listed manifest and stays approved", async () => {
  const { digest, pinned, files, told } = await loadedPin(null, CURSOR);
  expect({ pinned, told }).toEqual({ pinned: digest, told: false });
  expect(files).toContain(".cursor-plugin/plugin.json");
});

test("a file activates no subscription, whoever's runner and sign-in it names and whatever that runner reports: each waits for its person to enroll it again", async () => {
  const at = await setUp();
  const identities: string[] = [];
  // Every one of them made the owner's, on a runner and a sign-in that are someone else's.
  const forged = await fixture((given) => {
    for (const e of given.enrollments) Object.assign(e, { personId: "p1", enrolledAs: `enr_theirs_${e.harness}`, signInNeeded: false });
    identities.push(...given.enrollments.map((e) => e.identity));
  });
  const done = await load(at, forged);
  const waiting = { enrolledAs: null, signInNeeded: true, connectAgain: true, userId: at.ownerId };
  expect(await at.db.select().from(db.subscriptionEnrollments)).toMatchObject([waiting, waiting]);
  expect(done.signInAgain.subscriptions.listed).toHaveLength(2);
  // Its runner reconnects, signed in as each of them: they still wait.
  const [runner] = await at.db.select().from(db.runners);
  const harnesses = ["claude-code", "codex"] as const;
  await reportedSubscriptions(
    at.db,
    runner!.id,
    harnesses.map((harness, n) => ({ harness, identity: identities[n]!, signInNeeded: false })),
  );
  expect(await at.db.select().from(db.subscriptionEnrollments)).toMatchObject([waiting, waiting]);
  const step = (await at.db.select().from(db.stepRuns)).find((s) => s.placement?.kind === "personal")!;
  expect(await issueGrant(at.db, step.id, async () => {})).toEqual({ paused: "signin" });
});
test("only its own person enrolling it again takes a loaded subscription's place: another's on the same runner leaves their Job waiting", async () => {
  /** The owner's personal step, and the runner it waits on, in a workspace just loaded. */
  const loaded = async () => {
    const at = await setUp();
    await load(at, await fixture());
    const [runner] = await at.db.select().from(db.runners);
    const step = (await at.db.select().from(db.stepRuns)).find((s) => s.placement?.kind === "personal")!;
    const place = { id: runner!.id, organizationId: at.organizationId, workspaceId: at.workspaceId };
    return { at, step, place };
  };
  const identity = `sha256:${"e".repeat(64)}`;
  const { at, step, place } = await loaded();
  // Bob enrolls his own on the runner's Claude Code, which the owner's waited on.
  const [bob] = await at.db.select().from(db.user).where(eq(db.user.email, "bob@example.com"));
  const challenge = "bob's challenge, typed on the runner";
  await at.db.insert(db.subscriptionChallenges).values({
    ...{ id: "chal_bob", workspaceId: at.workspaceId, runnerId: place.id, userId: bob!.id },
    ...{ codeHash: createHash("sha256").update(challenge).digest("hex"), expiresAt: new Date(Date.now() + 60_000) },
  });
  expect(await confirmEnrollment(at.db, place, { harness: "claude-code", identity, challenge })).not.toBeNull();
  expect(await reEnroll(at.db, { runnerId: place.id })).toEqual([]);
  expect(await issueGrant(at.db, step.id, async () => {})).toEqual({ paused: "enrollment" });
  // The owner enrolls their own again: their Job moves to it, and is granted.
  const own = await loaded();
  const { challenge: theirs } = await call(router.runners.startEnrollment, { runnerId: own.place.id }, { context: own.at });
  const enrolled = await confirmEnrollment(own.at.db, own.place, { harness: "claude-code", identity, challenge: theirs });
  expect(await reEnroll(own.at.db, { runnerId: own.place.id })).toMatchObject([{ id: own.step.id }]);
  expect(await issueGrant(own.at.db, own.step.id, async () => {})).toMatchObject({ grant: { enrollmentId: enrolled } });
});
test("everyone who is in the workspace once it is loaded is told in their Inbox, each their own, and nobody still to join", async () => {
  const at = await setUp();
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
  const apart = { ...at, db: login };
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

test("a Job of an archive from before Custom workflows is told a Private workflow's start by its workflow limit; a later one as written", async () => {
  /** Each loaded run's `privateStart`, with whether a workflow is one of its limits; `format`: of the archive. */
  const loaded = async (format: number | null) => {
    const at = await setUp();
    const file = await fixture((given) =>
      given.limits.push({ id: "lm9", jobId: "j1", item: { kind: "workflow", id: "w1" }, createdAt: given.limits[0]!.createdAt }),
    );
    if (format !== null) editManifest(file, (m) => Object.assign(m, { format }));
    await load(at, file);
    const kept = await at.db.select({ runId: db.runLimits.runId }).from(db.runLimits).where(eq(db.runLimits.itemType, "workflow"));
    const limited = new Set(kept.map((l) => l.runId));
    const rows = await at.db.select({ id: db.runs.id, privateStart: db.runs.privateStart }).from(db.runs);
    return rows.map((r) => [limited.has(r.id), r.privateStart]);
  };
  const older = await loaded(8);
  expect(older).toContainEqual([true, true]);
  expect(older.every(([limited, started]) => limited === started)).toBe(true);
  expect((await loaded(null)).every(([, started]) => started === false)).toBe(true);
});
