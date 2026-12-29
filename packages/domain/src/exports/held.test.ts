// @module-tag long-running
import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { INSTALL_KINDS } from "../archive/format.ts";
import type { History, Setup } from "../archive/test-fixture.ts";
import * as db from "../db/schema.ts";
import { setTenancy, shared } from "../db/scope.ts";
import { fixture, load, marked, type Owner, PRIVATE, setUp, withOthers } from "../imports/test-support.ts";
import { type Contents, contentsOf, differences, exported, unasked } from "../imports/test-support-compare.ts";
import { sweepContent } from "../retention/sweep.ts";
import { router } from "../rpc/router.ts";
import { signedInAs } from "../runners/test-support.ts";

const BOB = "bob@example.com";
const HASH = "salt:the-hash-of-his-password";
const TWO_FACTOR = { secret: "his-two-factor-secret", backupCodes: "his-backup-codes", verified: true };

/** Bob's: what he keeps to himself, his triggers with what waits for them, and a hash of his password to look for. */
function his(given: Setup & History) {
  marked(given);
  for (const t of given.triggers) if (["tr1", "tr2", "tr4", "tr5", "tr6"].includes(t.id) || (t.config.kind === "primitive" && t.enabled)) t.ownerId = "p2";
  for (const a of (given as unknown as { accounts: { personId: string; password: string | null; twoFactor: unknown }[] }).accounts)
    if (a.personId === "p2") Object.assign(a, { password: HASH, twoFactor: TWO_FACTOR });
}
const linkOf = (done: Awaited<ReturnType<typeof load>>, email: string) => {
  const person = done.people.listed.find((p) => p.email === email);
  if (person?.is !== "invited") throw new Error(`${email} isn't invited`);
  return person.link.split("#")[1]!;
};
/** Someone with an account here, signed in. */
const arrives = async (at: Owner, id: string) => {
  await at.db.insert(db.user).values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return await signedInAs(at, id);
};
const accept = async (at: Owner, done: Awaited<ReturnType<typeof load>>, id = "bob") =>
  call(router.workspace.acceptInvitation, { token: linkOf(done, `${id}@example.com`) }, { context: await arrives(at, id) });

/** What moving through an install that holds others leaves behind, whoever it is of: its apps, its browsers and who was mailed. */
const KEPT = ["accounts", "enrollments", "personalGrants", "planCaps", "notificationSettings", "summaries"];
function moved(contents: Contents) {
  for (const kind of INSTALL_KINDS) if (!KEPT.includes(kind)) delete contents[kind];
  for (const tool of contents.tools!) tool.oauthStatus = null;
  // A case goes with its Job's content, by the period of the install it is on.
  for (const c of contents.cases!) c.contentUntil = "";
  unasked(contents);
}
/** The same, where he accepted with the account he has there. */
function accepted(contents: Contents) {
  moved(contents);
  delete contents.accounts;
  delete contents.notificationSettings;
  const him = contents.people!.find((p) => p.email === BOB)!;
  for (const key of Object.keys(him)) if (!["id", "email", "role", "organizationRole"].includes(key)) him[key] = null;
  contents.audit = contents.audit!.filter((a) => !["workspace.invitationAccepted", "trigger.updated", "trigger.workflowSchedule"].includes(a.action as string));
}
/** The file as an install that holds others exports it again, before anyone accepts. */
async function through(
  file: Awaited<ReturnType<typeof fixture>>,
  meanwhile: (at: Owner, done: Awaited<ReturnType<typeof load>>) => Promise<unknown> = async () => {},
) {
  const at = await withOthers();
  await meanwhile(at, await load(at, file));
  return exported(at);
}

test("what is held for someone who hasn't accepted yet moves on: alone, they have their account and all their things, as the first file had them", async () => {
  const file = await fixture(his);
  const again = await through(file);
  const at = await setUp();
  const done = await load(at, again);
  expect(done.people.listed).toContainEqual({ name: "Bob Example", email: BOB, is: "complete" });
  expect(await differences(file, await exported(at), moved)).toEqual({});
  expect(await at.db.select().from(db.heldRecords)).toEqual([]);
  // The two that were on, with the stored state each goes on from, and what waited for them.
  const [bob] = await at.db.select().from(db.user).where(eq(db.user.email, BOB));
  const triggers = Object.fromEntries((await at.db.select().from(db.triggers)).map((t) => [t.name, t]));
  expect(triggers).toMatchObject({
    ...{ tr2: { enabled: true, ownerId: bob!.id, nextFireAt: expect.any(Date) }, tr4: { enabled: false, ownerId: bob!.id } },
    ...{ tr5: { enabled: true, ownerId: bob!.id }, tr1: { enabled: true, ownerId: bob!.id } },
  });
  expect((await at.db.select().from(db.pollItems).where(eq(db.pollItems.status, "deferred"))).length).toBeGreaterThan(0);
  expect(await at.db.select().from(db.account).where(eq(db.account.userId, bob!.id))).toMatchObject([{ password: HASH }]);
});

test("on another install that holds others, it is held for them again, and theirs as they accept there", async () => {
  const file = await fixture(his);
  const again = await through(file);
  const at = await withOthers();
  const done = await load(at, again);
  const held = await at.db.select().from(db.heldRecords);
  expect(new Set(held.map((h) => h.email))).toEqual(new Set([BOB]));
  expect(JSON.stringify(held.filter((h) => h.kind === "messages"))).toContain(PRIVATE);
  expect((await at.db.select().from(db.triggers)).filter((t) => t.ownerId !== at.ownerId || (t.enabled && t.name === "tr2"))).toEqual([]);
  await accept(at, done);
  expect(await differences(file, await exported(at), accepted)).toEqual({});
  expect(await at.db.select().from(db.heldRecords)).toEqual([]);
});

test("someone held whose invitation a page made has a page's invitation on the next install too: its link enrolls no new account", async () => {
  const again = await through(await fixture(his), async (at) => {
    await at.db.update(db.workspaceInvitations).set({ fromPage: true }).where(eq(db.workspaceInvitations.email, BOB));
  });
  const at = await withOthers();
  await load(at, again);
  const invited = await at.db
    .select({ fromPage: db.workspaceInvitations.fromPage })
    .from(db.workspaceInvitations)
    .where(eq(db.workspaceInvitations.email, BOB));
  expect(invited).toEqual([{ fromPage: true }]);
});

test("how they sign in is held sealed, and is deleted as they accept", async () => {
  const at = await withOthers();
  const done = await load(at, await fixture(his));
  const said = async () => JSON.stringify(await at.db.select().from(db.heldRecords));
  expect(await said()).toContain('"kind":"accounts"');
  expect(await said()).not.toContain(HASH);
  await accept(at, done);
  expect(await said()).toBe("[]");
  expect(JSON.stringify(await at.db.select().from(db.account).where(eq(db.account.userId, "bob")))).not.toContain(HASH);
});

test("where several organizations share the install, how they sign in stays held: the copy has them without it, and its load invites them", async () => {
  const at = await withOthers();
  await load(at, await fixture(his));
  onTestFinished(() => setTenancy(at.db, shared));
  setTenancy(at.db, { ...shared, severalOrganizations: true });
  const again = await exported(at);
  const text = Buffer.concat([...again.bytes.values()]).toString();
  for (const secret of [HASH, TWO_FACTOR.secret, TWO_FACTOR.backupCodes]) expect(text).not.toContain(secret);
  // Loaded where its organization is alone: the test database is the same one, emptied.
  setTenancy(at.db, shared);
  const there = await setUp();
  const done = await load(there, again);
  expect(done.people.listed).toContainEqual(expect.objectContaining({ email: BOB, is: "invited" }));
  expect((await there.db.select().from(db.account)).map((a) => a.password)).not.toContain(HASH);
});

test("one of two accepted before the export: what is held for the other names the account of the first", async () => {
  const file = await fixture((given) => {
    his(given);
    given.people.push({ ...given.people[1]!, id: "p3", name: "Cleo Example", email: "cleo@example.com" });
    Object.assign(
      given.messages.find((m) => m.jobId === "j1")!,
      { authorId: "p3", text: "Ask {{dispand:p3}}" },
    );
  });
  const again = await through(file, (at, done) => accept(at, done, "cleo"));
  const { people, messages } = await contentsOf(again);
  const cleo = people!.filter((p) => p.email === "cleo@example.com");
  expect(cleo).toMatchObject([{ role: "member", name: "cleo" }]);
  expect(messages!.filter((m) => m.authorId === cleo[0]!.id)).toMatchObject([{ text: `Ask {{dispand:${cleo[0]!.id}}}` }]);
});

test("what changed since the import is as it is: what is gone takes what hung on it", async () => {
  const file = await fixture(his);
  const again = await through(file, async (at) => {
    await at.db.delete(db.triggers).where(eq(db.triggers.name, "tr5"));
    for (const table of [db.agents, db.harnesses, db.tools, db.runners, db.fields, db.tables]) await at.db.delete(table);
  });
  const at = await setUp();
  await load(at, again);
  const [bob] = await at.db.select().from(db.user).where(eq(db.user.email, BOB));
  expect((await at.db.select().from(db.runs).where(eq(db.runs.ownerId, bob!.id))).length).toBeGreaterThan(1);
  expect(await at.db.select().from(db.pages).where(eq(db.pages.ownerId, bob!.id))).toHaveLength(1);
  expect(await at.db.select().from(db.subscriptionEnrollments)).toEqual([]);
});

test("a trigger someone took over since is theirs in the copy too", async () => {
  const again = await through(await fixture(his), async (at) => {
    const [schedule] = await at.db.select().from(db.triggers).where(eq(db.triggers.name, "tr2"));
    await call(router.triggers.update, { id: schedule!.id, takeOver: true, enabled: true }, { context: at });
  });
  const { people, triggers } = await contentsOf(again);
  const owner = people!.find((p) => p.organizationRole === "owner")!;
  expect(triggers!.find((t) => t.name === "tr2")).toMatchObject({ enabled: true, ownerId: owner.id, changedById: owner.id });
});

test("the automations hold travels held by whoever put it there, and released since the import, the copy is held by nobody", async () => {
  const file = await fixture(his);
  const { settings } = await contentsOf(await through(file));
  const bob = (await contentsOf(file)).people!.find((p) => p.email === BOB)!;
  expect(settings).toMatchObject([{ automationsHeldAt: expect.any(String), automationsHeldById: bob.id }]);
  const again = await through(file, (at) => call(router.workspace.releaseAutomations, undefined, { context: at }));
  expect((await contentsOf(again)).settings).toMatchObject([{ automationsHeldAt: null, automationsHeldById: null }]);
});

test("someone given a role without accepting is one person in the copy, with what is held for their address and what they made since", async () => {
  const again = await through(await fixture(his), async (at) => {
    await arrives(at, "bob");
    await at.db.insert(db.organizationMembers).values({ organizationId: at.organizationId, userId: "bob", role: "member" });
    await call(router.organization.assign, { workspaceId: at.workspaceId, userId: "bob", role: "manager" }, { context: at });
    const [held] = await at.db.select().from(db.heldRecords).where(eq(db.heldRecords.kind, "privateMemories"));
    const { path, agentId } = held!.record as { path: string; agentId: string };
    const written = { name: "Since", description: "Since", type: "fact" as const, body: "written since", author: { type: "user" as const }, revision: 1 };
    const of = { id: "mem_since", workspaceId: at.workspaceId, scope: "person" as const, personId: "bob", ownerId: "bob", agentId, path };
    await at.db.insert(db.memories).values({ ...of, ...written } as never);
    await at.db.insert(db.notificationSettings).values({ userId: "bob" });
  });
  const { people, privateMemories, notificationSettings, invitations } = await contentsOf(again);
  const him = people!.filter((p) => p.email === BOB);
  expect(him).toMatchObject([{ role: "manager", name: "bob" }]);
  expect(privateMemories!.filter((m) => m.personId === him[0]!.id).map((m) => m.body)).toEqual(["written since", PRIVATE]);
  expect(notificationSettings!.filter((s) => s.personId === him[0]!.id)).toHaveLength(1);
  expect(invitations!.filter((i) => i.email === BOB)).toEqual([]);
});

test("past the retention, what is left of them moves: who they are, their role and what they made for everyone", async () => {
  const again = await through(await fixture(his), (at) => sweepContent(at.db, new Date(Date.now() + 91 * 24 * 3600_000)));
  const at = await setUp();
  const done = await load(at, again);
  // A file that brings no sign-in of his invites him, and holds what he made to be his as he accepts.
  expect(done.people.listed).toContainEqual(expect.objectContaining({ name: "Bob Example", email: BOB, is: "invited" }));
  const authored = await at.db
    .select()
    .from(db.heldRecords)
    .where(and(eq(db.heldRecords.kind, "authored"), eq(db.heldRecords.email, BOB)));
  expect(authored).not.toEqual([]);
  expect(JSON.stringify(await at.db.select().from(db.messages))).not.toContain(PRIVATE);
});
