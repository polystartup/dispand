// @module-tag long-running
import { readFile } from "node:fs/promises";
import { call } from "@orpc/server";
import { symmetricEncrypt } from "better-auth/crypto";
import { eq, getTableName, inArray, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { expect, test, vi } from "vitest";
import { INSTALL_KINDS } from "../archive/format.ts";
import type { History, Setup } from "../archive/test-fixture.ts";
import * as db from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { setHeld, signedInAs } from "../runners/test-support.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { pastHold } from "../workspace/hold.ts";
import { GIVEN_BACK, saidAs } from "./join.ts";
import { accepted, confirmed, everything, fixture, load, marked, type Owner, PRIVATE, review, run, sealed, setUp, upload, withOthers } from "./test-support.ts";
import { differences, exported, unasked } from "./test-support-compare.ts";

/** Bob's too: a schedule, a poll, a webhook with a delivery that waits, a trigger that is off, and what others' things say of him. */
function his(given: Setup & History) {
  marked(given);
  for (const t of given.triggers) if (["tr2", "tr4", "tr5", "tr6"].includes(t.id)) t.ownerId = "p2";
  given.privateMemories[0]!.path = "tone.md";
  // A deferred change of his table trigger waits with it.
  for (const t of given.triggers) if (t.config.kind === "primitive" && t.enabled) t.ownerId = "p2";
}
const withBob = async (at: Owner) => {
  await at.db.insert(db.user).values({ id: "bob", name: "Robert", email: "bob@example.com", description: "His own words", emailVerified: true });
  return signedInAs(at, "bob");
};
const linkOf = (done: Awaited<ReturnType<typeof load>>, email: string) => {
  const person = done.people.listed.find((p) => p.email === email);
  if (person?.is !== "invited") throw new Error(`${email} isn't invited`);
  return person.link.split("#")[1]!;
};
const triggersOf = async (at: Owner) =>
  Object.fromEntries((await at.db.select().from(db.triggers)).map(({ name, enabled, ownerId, nextFireAt }) => [name, { enabled, ownerId, nextFireAt }]));
/** The tables that name someone by an id that no account has. */
async function strangers(at: Owner): Promise<string[]> {
  const known = new Set((await at.db.select().from(db.user)).map((u) => u.id));
  const found: string[] = [];
  for (const table of Object.values(db) as unknown[]) {
    if (!is(table, PgTable)) continue;
    const { rows } = (await at.db.execute(sql`select t::text as said from ${table} t`)) as unknown as { rows: { said: string }[] };
    for (const { said } of rows) for (const id of said.match(/user_[0-9A-Z]{26}/g) ?? []) if (!known.has(id)) found.push(getTableName(table));
  }
  return [...new Set(found)];
}

// Loads a whole file twice: past a minute on a CI shard measuring coverage.
test("a file that names one address with an account here and one without is answered the same for both, and makes neither a member", async () => {
  const at = await withOthers();
  const known = "known@example.com";
  const unknown = "wholy@example.com";
  await at.db.insert(db.user).values({ id: "known", name: "Known", email: known });
  await at.db.insert(db.organizationMembers).values({ organizationId: at.organizationId, userId: "known", role: "member" });
  await confirmed(at);
  const file = async (bob: string) =>
    sealed(
      await fixture((given) => {
        his(given);
        given.people[1]!.email = bob;
        given.people.push({ ...given.people[1]!, id: "p3", name: "Cleo Example", email: bob === known ? unknown : known });
        given.accounts = given.accounts.filter((a) => a.personId !== "p3");
      }),
    );
  /** What was answered, but for each address and what is drawn anew each time. */
  const said = (answer: unknown, bob: string) =>
    JSON.stringify(answer)
      .replaceAll(bob, "<bob>")
      .replaceAll(bob === known ? unknown : known, "<cleo>")
      .replaceAll(/invitation#[\w-]{43}/g, "invitation#")
      .replaceAll(/runner_[0-9A-Z]{26}/g, "runner_");
  const before = (await everything(at))["account"];
  const answers: string[][] = [];
  for (const bob of [known, unknown]) {
    // The same workspace, emptied by the next load once it was moved away.
    if (answers.length > 0) {
      await setHeld(at, true);
      await at.db.transaction(async (tx) => {
        await pastHold(tx, "mark", at.workspaceId);
        await tx.update(db.workspaces).set({ exportedAt: new Date(), name: "Main workspace" }).where(eq(db.workspaces.id, at.workspaceId));
      });
    }
    await upload(at, await file(bob));
    const reviewed = accepted(await review(at));
    expect(reviewed.accounts).toMatchObject({ rule: "shared", invitations: { listed: [bob, bob === known ? unknown : known, "eve@example.com"], more: 0 } });
    expect(Object.keys(reviewed.accounts).toSorted()).toEqual(["held", "invitations", "rule"]);
    const done = accepted(await run({ ...at, gitFileUrls: true } as Owner));
    expect(done.people.listed.map((p) => p.is)).toEqual(["invited", "invited", "invited"]);
    answers.push([said({ ...reviewed, target: "" }, bob), said(done, bob)]);
    const members = await at.db.select().from(db.workspaceMembers).where(eq(db.workspaceMembers.workspaceId, at.workspaceId));
    expect(members.map((m) => m.userId)).toEqual([at.ownerId]);
    expect(
      JSON.stringify(await call(router.workspace.invitations, { organizationId: at.organizationId, workspaceId: at.workspaceId }, { context: at })),
    ).toContain(known);
  }
  expect(answers[0]).toEqual(answers[1]);
  expect((await everything(at))["account"]).toEqual(before);
});

test("someone who has an account accepts with it: it stays as it is, and their chats, things and triggers are theirs, each trigger as it was", async () => {
  const at = await withOthers();
  const bob = await withBob(at);
  const done = await load(at, await fixture(his));
  // The page that may ask him doesn't until it is approved again, and the finish list counts it, naming nothing. Its team it still asks.
  expect(done.repairs.listed).toContainEqual({ key: "import.repair.asksFewer", values: { count: 1 } });
  const asked = await at.db
    .select({ powers: db.pageVersions.powers })
    .from(db.pageVersions)
    .innerJoin(db.pages, eq(db.pages.id, db.pageVersions.pageId))
    .where(eq(db.pages.workspaceId, at.workspaceId));
  expect(asked.flatMap((v) => (v.powers as { askApproval?: { to: string[] } }).askApproval?.to ?? [])).toEqual([expect.stringMatching(/^team_/)]);
  const identity = async () => {
    const all = await everything(at);
    return [all.user, all.account, all.notification_settings];
  };
  const [account] = await at.db.select().from(db.account).where(eq(db.account.userId, "bob"));
  const [person] = await at.db.select().from(db.user).where(eq(db.user.id, "bob"));
  const before = await identity();

  // Until then each trigger of his is off, and says why.
  expect(await triggersOf(at)).toMatchObject({ tr2: { enabled: false }, tr5: { enabled: false }, tr1: { enabled: true, ownerId: at.ownerId } });
  const [schedule] = await at.db.select().from(db.triggers).where(eq(db.triggers.name, "tr2"));
  const shown = () => call(router.triggers.get, { id: schedule!.id }, { context: at });
  expect(await shown()).toMatchObject({ enabled: false, waitsFor: "Bob Example", owner: { name: "Bob Example", you: false } });
  await expect(call(router.triggers.update, { id: schedule!.id, enabled: true }, { context: at })).rejects.toMatchObject({
    data: { key: "triggers.waitsFor", values: { person: "Bob Example" } },
  });
  // Nor may anyone put it on his subscription.
  await expect(call(router.triggers.update, { id: schedule!.id, workspaceKey: false }, { context: at })).rejects.toMatchObject({ code: "CONFLICT" });
  const [workflow] = (await at.db.select().from(db.schedules)).map((s) => s.workflowId);
  expect((await call(router.workflows.get, { id: workflow! }, { context: at })).schedule).toMatchObject({ enabled: false, waitsFor: "Bob Example" });
  await expect(call(router.workflows.setScheduleEnabled, { id: workflow!, enabled: true }, { context: at })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await at.db.select().from(db.pollItems).where(eq(db.pollItems.status, "deferred"))).toEqual([]);
  const held = await at.db.select().from(db.heldRecords);
  const conversations = held.filter((h) => h.kind === "jobs").map((h) => h.recordId!);

  await call(router.workspace.acceptInvitation, { token: linkOf(done, "bob@example.com") }, { context: bob });
  expect(await identity()).toEqual(before);
  expect(await at.db.select().from(db.account).where(eq(db.account.userId, "bob"))).toEqual([account]);
  expect(await at.db.select().from(db.user).where(eq(db.user.id, "bob"))).toEqual([person]);
  expect((await at.auth.api.signInEmail({ body: { email: "bob@example.com", password: "bob's password" } })).user.id).toBe("bob");

  expect(await triggersOf(at)).toMatchObject({
    ...{ tr2: { enabled: true, ownerId: "bob", nextFireAt: schedule!.nextFireAt }, tr5: { enabled: true, ownerId: "bob" } },
    ...{ tr4: { enabled: false, ownerId: "bob" }, tr1: { enabled: true, ownerId: at.ownerId } },
  });
  expect(await shown()).not.toHaveProperty("waitsFor");
  expect(await at.db.select().from(db.schedules)).toMatchObject([{ enabled: true, ownerId: "bob" }]);
  expect((await at.db.select().from(db.pollItems).where(eq(db.pollItems.status, "deferred"))).length).toBeGreaterThan(0);

  // His chats are his to read, and nobody else's.
  const in_ = { ...bob, headers: new Headers([...bob.headers, ["dispand-organization", at.organizationId], ["dispand-workspace", at.workspaceId]]) };
  for (const id of conversations) {
    await call(router.jobs.get, { id }, { context: in_ });
    await expect(call(router.jobs.get, { id }, { context: at })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }
  expect(JSON.stringify(await at.db.select().from(db.messages).where(inArray(db.messages.runId, conversations)))).toContain(PRIVATE);
  expect(await at.db.select().from(db.memories).where(eq(db.memories.personId, "bob"))).toMatchObject([{ body: PRIVATE, ownerId: "bob" }]);
  expect(await at.db.select().from(db.pages).where(eq(db.pages.ownerId, "bob"))).toMatchObject([{ title: PRIVATE }]);
  // What he made for everyone too, his picture with its bytes, and every place that names him.
  expect(await at.db.select().from(db.rows)).toMatchObject([{ ownerId: "bob" }]);
  const [photo] = await at.db.select().from(db.attachments).where(eq(db.attachments.name, "photo.png"));
  expect(photo).toMatchObject({ ownerId: "bob" });
  expect(conversations).toContain(photo!.jobId);
  expect((await at.files.read("bob", photo!.id))?.length).toBe(13);
  expect(await strangers(at)).toEqual([]);
  // Nothing is held for him, and what is known of him is his account's to say.
  expect(await at.db.select().from(db.heldRecords)).toEqual([]);
  expect((await at.db.select().from(db.workspaces).where(eq(db.workspaces.id, at.workspaceId)))[0]!.releasedAt).not.toBeNull();
});

test("an away person's chat whose content was removed keeps none of its helpers, held or not", async () => {
  const heldHelpers = async (at: Owner) => (await at.db.select().from(db.heldRecords)).filter((h) => h.kind === "helpers").length;
  const kept = await withOthers();
  await withBob(kept);
  await load(kept, await fixture(his));
  expect(await heldHelpers(kept)).toBeGreaterThan(0);
  const at = await withOthers();
  await withBob(at);
  await load(
    at,
    await fixture((given) => {
      his(given);
      given.jobs.find((j) => j.id === "j1")!.contentRemovedAt = "2026-03-05T00:00:00.000Z";
    }),
  );
  expect(await heldHelpers(at)).toBe(0);
  expect(await at.db.select().from(db.jobHelpers)).toEqual([]);
});

test("someone whose account has two-factor on accepts with it: their second factor and password stay their own, never the file's", async () => {
  const at = await withOthers();
  const bob = await withBob(at);
  const key = (await at.auth.$context).secretConfig;
  await at.db.insert(db.twoFactor).values({
    ...{ id: "tf_bob", userId: "bob", verified: true },
    ...{ secret: await symmetricEncrypt({ key, data: "his own secret" }), backupCodes: await symmetricEncrypt({ key, data: "his own codes" }) },
  });
  await at.db.update(db.user).set({ twoFactorEnabled: true }).where(eq(db.user.id, "bob"));
  const signIn = async () => [
    await at.db.select().from(db.account).where(eq(db.account.userId, "bob")),
    await at.db.select().from(db.twoFactor),
    await at.db.select({ on: db.user.twoFactorEnabled }).from(db.user).where(eq(db.user.id, "bob")),
  ];
  const before = await signIn();
  const done = await load(at, await fixture(his));
  await call(router.workspace.acceptInvitation, { token: linkOf(done, "bob@example.com") }, { context: bob });
  expect(await signIn()).toEqual(before);
  const asked = await at.auth.api.signInEmail({ body: { email: "bob@example.com", password: "bob's password" } });
  expect(asked).toMatchObject({ twoFactorRedirect: true });
});

test("what is given back is all the file had of them, and nothing else changed: an export of the workspace says what the file did", async () => {
  const at = await withOthers();
  const bob = await withBob(at);
  const file = await fixture(his);
  await call(router.workspace.acceptInvitation, { token: linkOf(await load(at, file), "bob@example.com") }, { context: bob });
  const lost = await differences(file, await exported(at), (contents) => {
    // His account is the one he had, and this install isn't the file's nor alone: its accounts, apps, browsers and settings are its own.
    const [him] = contents.people!.filter((p) => p.email === "bob@example.com");
    for (const key of Object.keys(him!)) if (!["id", "email", "role", "organizationRole"].includes(key)) him![key] = null;
    for (const kind of INSTALL_KINDS) if (!["enrollments", "personalGrants", "planCaps", "summaries"].includes(kind)) delete contents[kind];
    for (const tool of contents.tools!) tool.oauthStatus = null;
    // By this install's period.
    for (const c of contents.cases!) c.contentUntil = "";
    unasked(contents);
    contents.audit = contents.audit!.filter(
      (a) => !["workspace.invitationAccepted", "trigger.updated", "trigger.workflowSchedule"].includes(a.action as string),
    );
  });
  expect(lost).toEqual({});
});

test("someone new makes their account as they accept, and finds the same", async () => {
  const at = await withOthers();
  const done = await load(at, await fixture(his));
  const token = linkOf(done, "bob@example.com");
  await call(router.workspace.registerInvitation, { token, email: "bob@example.com", name: "Bob", password: "a password of his" }, { context: at });
  const { user } = await at.auth.api.signInEmail({ body: { email: "bob@example.com", password: "a password of his" } });
  expect(await triggersOf(at)).toMatchObject({ tr2: { enabled: true, ownerId: user.id }, tr4: { enabled: false, ownerId: user.id } });
  expect(await at.db.select().from(db.memories).where(eq(db.memories.personId, user.id))).toMatchObject([{ body: PRIVATE }]);
  expect(await at.db.select().from(db.pages).where(eq(db.pages.ownerId, user.id))).toMatchObject([{ title: PRIVATE }]);
  expect((await at.db.select().from(db.runs).where(eq(db.runs.ownerId, user.id))).length).toBeGreaterThan(1);
  // Their account was made for it: they are told as they chose there.
  expect(await at.db.select().from(db.notificationSettings).where(eq(db.notificationSettings.userId, user.id))).toHaveLength(1);
  expect(await strangers(at)).toEqual([]);
  expect(await at.db.select().from(db.heldRecords)).toEqual([]);
});

test("where nothing else is, someone in it the file has no sign-in of is invited by their address, and makes their account as they accept", async () => {
  const at = await setUp();
  const done = await load(
    at,
    await fixture((given) => {
      given.accounts = given.accounts.filter((a) => a.personId !== "p2");
    }),
  );
  expect(await at.db.select().from(db.user).where(eq(db.user.email, "bob@example.com"))).toEqual([]);
  const token = linkOf(done, "bob@example.com");
  await call(router.workspace.registerInvitation, { token, email: "bob@example.com", name: "Bob", password: "a password of his" }, { context: at });
  const { user } = await at.auth.api.signInEmail({ body: { email: "bob@example.com", password: "a password of his" } });
  expect(await at.db.select().from(db.workspaceMembers).where(eq(db.workspaceMembers.userId, user.id))).toMatchObject([{ role: "member" }]);
});

test("an acceptance that fails gives nothing back: no member, no file moved, everything held as it was", async () => {
  const at = await withOthers();
  const bob = await withBob(at);
  const token = linkOf(await load(at, await fixture(his)), "bob@example.com");
  const before = await everything(at);
  const put = vi.spyOn(at.files, "put");
  await at.db.execute(sql`create function fail_join() returns trigger language plpgsql as $$ begin raise exception 'injected'; end $$`);
  await at.db.execute(sql`create trigger fail_join before update on attachments for each row execute function fail_join()`);
  try {
    await expect(call(router.workspace.acceptInvitation, { token }, { context: bob })).rejects.toThrow();
  } finally {
    await at.db.execute(sql`drop function fail_join() cascade`);
  }
  expect(await everything(at)).toEqual(before);
  for (const [owner, id] of put.mock.calls) expect(await at.files.read(owner, id)).toBeNull();
  await call(router.workspace.acceptInvitation, { token }, { context: bob });
});

test("what went meanwhile stops nobody: an agent, a table, a runner and a trigger deleted since leave what is given back without them", async () => {
  const at = await withOthers();
  const bob = await withBob(at);
  const token = linkOf(await load(at, await fixture(his)), "bob@example.com");
  await at.db.delete(db.triggers).where(eq(db.triggers.name, "tr5"));
  // What names a thing goes before it, as the product's own deletions do.
  for (const table of [db.agents, db.harnesses, db.tools, db.runners, db.fields, db.tables]) await at.db.delete(table);
  await call(router.workspace.acceptInvitation, { token }, { context: bob });
  expect((await at.db.select().from(db.runs).where(eq(db.runs.ownerId, "bob"))).length).toBeGreaterThan(1);
  expect(await at.db.select().from(db.pages).where(eq(db.pages.ownerId, "bob"))).toHaveLength(1);
  expect(await at.db.select().from(db.heldRecords)).toEqual([]);
});

test("two of them accept one after the other: what is given back to the first names the second once they are here", async () => {
  const at = await withOthers();
  const bob = await withBob(at);
  const done = await load(
    at,
    await fixture((given) => {
      his(given);
      given.people.push({ ...given.people[1]!, id: "p3", name: "Cleo Example", email: "cleo@example.com" });
      // Cleo wrote in Bob's chat, and he mentions her there.
      const [first] = given.messages.filter((m) => m.jobId === "j1");
      Object.assign(first!, { authorId: "p3", text: "Ask {{dispand:p3}}" });
    }),
  );
  await call(router.workspace.acceptInvitation, { token: linkOf(done, "bob@example.com") }, { context: bob });
  const named = () =>
    at.db
      .select()
      .from(db.messages)
      .where(sql`${db.messages.text} like 'Ask user%' or ${db.messages.text} = 'Ask cleo'`);
  expect(await named()).toMatchObject([{ ownerId: at.ownerId }]);
  const kept = await at.db.select().from(db.heldRecords);
  // Of Bob, only which account stands for his id.
  expect(kept.filter((h) => JSON.stringify(h).includes("bob"))).toMatchObject([{ kind: "person", email: "", name: "", record: { userId: "bob" } }]);
  await at.db.insert(db.user).values({ id: "cleo", name: "Cleo", email: "cleo@example.com" });
  const cleo = await signedInAs(at, "cleo");
  await call(router.workspace.acceptInvitation, { token: linkOf(done, "cleo@example.com") }, { context: cleo });
  expect(await named()).toMatchObject([{ ownerId: "cleo", text: "Ask cleo" }]);
  expect(await strangers(at)).toEqual([]);
  expect(await at.db.select().from(db.heldRecords)).toEqual([]);
});

// Two connections at once: PGlite has one.
test.skipIf(!onPostgres)("two of them who accept at once both come in, and neither's things name a stranger", async () => {
  const at = await withOthers();
  const bob = await withBob(at);
  await at.db.insert(db.user).values({ id: "cleo", name: "Cleo", email: "cleo@example.com" });
  const cleo = await signedInAs(at, "cleo");
  const done = await load(
    at,
    await fixture((given) => {
      his(given);
      given.people.push({ ...given.people[1]!, id: "p3", name: "Cleo Example", email: "cleo@example.com" });
      for (const m of given.messages) if (m.jobId === "j1") m.authorId = "p3";
      given.privateMemories.push({ ...given.privateMemories[0]!, id: "pm9", personId: "p3", ownerId: "p2", path: "hers.md" });
    }),
  );
  await Promise.all(
    [bob, cleo].map((context) => call(router.workspace.acceptInvitation, { token: linkOf(done, `${context.ownerId}@example.com`) }, { context })),
  );
  expect(await strangers(at)).toEqual([]);
  expect(await at.db.select().from(db.heldRecords)).toEqual([]);
  expect(await at.db.select().from(db.memories).where(eq(db.memories.path, "hers.md"))).toMatchObject([{ personId: "cleo", ownerId: "bob" }]);
});

test("a trigger taken over meanwhile is whose took it, and waits for nobody", async () => {
  const at = await withOthers();
  const bob = await withBob(at);
  const token = linkOf(await load(at, await fixture(his)), "bob@example.com");
  const [schedule] = await at.db.select().from(db.triggers).where(eq(db.triggers.name, "tr2"));
  const taken = await call(router.triggers.update, { id: schedule!.id, takeOver: true, enabled: true }, { context: at });
  expect(taken).toMatchObject({ enabled: true, owner: { you: true } });
  expect(taken).not.toHaveProperty("waitsFor");
  await call(router.workspace.acceptInvitation, { token }, { context: bob });
  expect(await triggersOf(at)).toMatchObject({ tr2: { enabled: true, ownerId: at.ownerId }, tr5: { enabled: true, ownerId: "bob" } });
});

test("a Question about an away person's private call on a shared conversation is held for them: nobody's until they accept, then theirs", async () => {
  const at = await withOthers();
  const bob = await withBob(at);
  const asked = "Did this happen? send on Mail (call te5).";
  const done = await load(
    at,
    await fixture((given) => {
      his(given);
      const [te] = given.toolEffects;
      given.toolEffects.push({
        ...te!,
        id: "te5",
        jobId: "j2",
        stepId: null,
        state: "uncertain",
        personal: true,
        personId: "p2",
        questionId: "qu16",
        settledAt: null,
      });
      const [q] = given.questions;
      given.questions.push({
        ...q!,
        ...{ id: "qu16", ownerId: "p2", addresseeId: "p2", jobId: "j2", stepId: null, sessionId: null, sessionQuestion: null, placement: "notifications" },
        ...{
          kind: "question",
          status: "pending",
          apart: true,
          remember: null,
          proposalId: null,
          grantId: null,
          answer: null,
          answeredAt: null,
          answeredBy: null,
        },
        payload: {
          kind: "choice",
          questions: [{ question: asked, header: "Outcome unknown", options: [{ label: "It happened", description: null }], multiSelect: false }],
        },
        about: { tool: "Mail", action: "send", description: "", toolId: "tl1", limit: null },
      });
    }),
  );
  const held = async () => {
    const [q] = await at.db
      .select()
      .from(db.questions)
      .where(sql`${db.questions.payload}::text like ${"%call te5%"}`);
    return q!;
  };
  const q = await held();
  // Nobody's, not the importer's: in no Inbox, and on the Job's page of no reader, its person's whoever else it was loaded for.
  expect(q).toMatchObject({ status: "pending", ownerId: null, addresseeId: null });
  const listed = await call(router.questions.list, { status: "all" }, { context: at });
  expect(JSON.stringify(listed)).not.toContain("call te5");
  const page = await call(router.runs.get, { runId: q.runId! }, { context: at });
  expect(JSON.stringify(page)).not.toContain("call te5");
  // Once they accept, theirs, as the call is.
  await call(router.workspace.acceptInvitation, { token: linkOf(done, "bob@example.com") }, { context: bob });
  expect(await held()).toMatchObject({ status: "pending", ownerId: "bob", addresseeId: "bob" });
  const [effect] = await at.db.select().from(db.toolEffects).where(eq(db.toolEffects.questionId, q.id));
  expect(effect).toMatchObject({ ownUserId: "bob" });
  expect(JSON.stringify(await call(router.questions.list, { status: "pending" }, { context: bob }))).toContain("call te5");
});

test("every place the import keeps for whoever made it is one giving back knows", async () => {
  const at = await withOthers();
  await load(at, await fixture(his));
  const authored = await at.db.select().from(db.heldRecords).where(eq(db.heldRecords.kind, "authored"));
  const places = new Set(authored.map(({ record }) => `${(record as { kind: string }).kind} ${(record as { at: string }).at}`));
  expect([...places].filter((place) => !GIVEN_BACK.has(place))).toEqual([]);
  // And each it knows is a place the import writes: read of its code, as no fixture has them all.
  const code = await readFile(new URL("write.ts", import.meta.url), "utf8");
  const written = [
    ...[...code.match(/const LINKS = new Set<Kind>\(\[(.*?)\]/)![1]!.matchAll(/\w+/g)].map(([kind]) => `${kind} jobId`),
    ...[...code.matchAll(/#(?:owner|privateOwner)\("(\w+)"/g)].map(([, kind]) => `${kind} ownerId`),
    ...[...code.matchAll(/#by\("(\w+)",[^;]*?"([\w.[\]]+)"/g)].map(([, kind, place]) => `${kind} ${place}`),
  ];
  expect([...new Set(written)].toSorted()).toEqual([...GIVEN_BACK].toSorted());
});

test("with twelve people or more, p1 and p12 each stay who they are in what is given back", () => {
  const said = saidAs(new Map(Array.from({ length: 12 }, (_, i) => [`p${i + 1}`, `user_${i + 1}`])));
  expect(said({ ownerId: "p12", personId: "p1", seen: ["p2", "p11"], note: "p120 isn't one" })).toEqual({
    ownerId: "user_12",
    personId: "user_1",
    seen: ["user_2", "user_11"],
    note: "p120 isn't one",
  });
});
