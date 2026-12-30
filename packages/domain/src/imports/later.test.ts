// @module-tag long-running
import { call } from "@orpc/server";
import { asc, eq, isNotNull, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import type { History, Setup } from "../archive/test-fixture.ts";
import * as db from "../db/schema.ts";
import { runContentUntil } from "../retention/period.ts";
import { router } from "../rpc/router.ts";
import { signedInAs } from "../runners/test-support.ts";
import { fixture, load, type Owner, setUp, withOthers } from "./test-support.ts";
import { differences, exported } from "./test-support-compare.ts";

// Each loads a whole file, some twice: past a minute on a CI shard measuring coverage beside the archive's 100,000 rows.

// What the product keeps beside a workspace's own setup and history, moved: teams, saved cases, morning summaries, holds, and how someone signs in elsewhere.

const BOB = "bob@example.com";
const HELD = new Date("2026-03-04T05:06:07.089Z");
const NOTES = ["Ask the owner first", "Then turn it on"];
const WOULD = { kind: "change" as const, items: [{ tool: "Mail", action: "send", input: { to: "ada@example.com" } }] };
const FILTERED = { push: { count: 3, at: "2026-03-04T05:06:07.000Z" }, "": { count: 1, at: "2026-03-03T05:06:07.000Z" } };

/** A workspace with one of each, as the product keeps them. */
async function source() {
  const at = await setUp();
  // The fixture has some of its own.
  await load(
    at,
    await fixture((given) => {
      Object.assign(given, { teams: [], cases: [], summaries: [], grants: given.grants.filter((g) => g.subject.kind !== "team") });
      // Its page asks no team then.
      for (const page of given.pages) for (const a of page.approvals) delete a.powers.askApproval?.teams;
      for (const j of given.jobs) Object.assign(j, { caseId: null, wouldHave: null });
      for (const t of given.triggers) Object.assign(t, { webhookFiltered: [], heldAt: null, heldById: null, heldByAgent: false });
    }),
  );
  const { workspaceId, ownerId } = at;
  const [bob] = await at.db.select().from(db.user).where(eq(db.user.email, BOB));
  await at.db.insert(db.teams).values({ id: "team_1", workspaceId, name: "Finance", description: "Who pays", createdAt: HELD, updatedAt: HELD });
  await at.db.insert(db.teamMembers).values([ownerId, bob!.id].map((userId) => ({ teamId: "team_1", userId })));
  const [run] = await at.db
    .select()
    .from(db.runs)
    .where(sql`${db.runs.trigger} ->> 'type' = 'event' and ${db.runs.agentId} is not null and ${db.runs.conversationId} is null`);
  const [row] = await at.db.select().from(db.rows);
  const { eventId } = run!.trigger as { eventId: string };
  await at.db.insert(db.cases).values({
    ...{ id: "case_1", workspaceId, agentId: run!.agentId!, title: "Acme", note: "The odd one", sourceRunId: run!.id, createdBy: bob!.id, createdAt: HELD },
    ...{ input: { kind: "event", eventId, outputs: { table_id: row!.tableId, row_id: row!.id } }, contentUntil: new Date("2026-06-01T00:00:00Z") },
  });
  // A Job that ran the case, and what it was stopped at.
  const [ran] = await at.db
    .select()
    .from(db.runs)
    .where(sql`${db.runs.trigger} ->> 'type' = 'poll' and ${db.runs.conversationId} is null`);
  await at.db
    .update(db.runs)
    .set({ wouldHave: WOULD, trigger: { ...ran!.trigger, trial: true, case: "case_1" } as never })
    .where(eq(db.runs.id, ran!.id));
  await at.db.insert(db.morningSummaries).values({ workspaceId, userId: bob!.id, summarizedOn: "2026-03-04", summarizedFrom: null, summarizedAt: HELD });
  await at.db.update(db.notificationSettings).set({ summaryHour: 8, summaryTimeZone: "Europe/Paris" }).where(eq(db.notificationSettings.userId, bob!.id));
  await at.db.update(db.triggers).set({ webhookFiltered: FILTERED }).where(eq(db.triggers.name, "tr6"));
  await at.db.update(db.triggers).set({ heldAt: HELD, heldBy: bob!.id }).where(eq(db.triggers.name, "tr2"));
  await at.db.update(db.triggers).set({ heldAt: HELD, heldByAgent: true }).where(eq(db.triggers.name, "tr6"));
  const [proposal] = await at.db.select().from(db.proposals).where(eq(db.proposals.plugin, "Acme Law"));
  const [first, ...rest] = proposal!.items;
  const reason = { key: "triggers.moved" as const };
  await at.db
    .update(db.proposals)
    .set({ setupNotes: NOTES, items: [{ ...first!, overHold: HELD.toISOString(), reason }, ...rest] })
    .where(eq(db.proposals.id, proposal!.id));
  const [step] = await at.db.select().from(db.setupSteps).where(isNotNull(db.setupSteps.manager));
  const { items, ...manager } = step!.manager!;
  await at.db
    .update(db.setupSteps)
    .set({ manager: { ...manager, items: items.map((i) => ({ ...i, overHold: HELD.toISOString() })), notes: NOTES } })
    .where(eq(db.setupSteps.id, step!.id));
  return at;
}

/** All of it as an install has it, each person by their address and each thing by its name. */
async function kept(at: Owner) {
  const { teams, teamMembers, cases, runs, triggers, morningSummaries: s, notificationSettings: n, proposals, setupSteps, user } = db;
  const members = await at.db
    .select({ team: teams.name, email: user.email })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .innerJoin(user, eq(user.id, teamMembers.userId))
    .orderBy(asc(user.email));
  const saved = await at.db.select().from(cases);
  const [row] = await at.db.select().from(db.rows);
  const ran = await at.db.select().from(runs).where(isNotNull(runs.wouldHave));
  const held = await at.db
    .select({ name: triggers.name, enabled: triggers.enabled, heldAt: triggers.heldAt, by: user.email, byAgent: triggers.heldByAgent })
    .from(triggers)
    .leftJoin(user, eq(user.id, triggers.heldBy))
    .where(isNotNull(triggers.heldAt))
    .orderBy(asc(triggers.name));
  const [creator] = saved[0]?.createdBy ? await at.db.select().from(user).where(eq(user.id, saved[0].createdBy)) : [];
  const [proposal] = await at.db.select().from(proposals).where(eq(proposals.plugin, "Acme Law"));
  const [step] = await at.db.select().from(setupSteps).where(isNotNull(setupSteps.manager));
  return {
    teams: (await at.db.select().from(teams).orderBy(asc(teams.createdAt), asc(teams.name))).map(({ id: _id, workspaceId: _w, ...t }) => t),
    members,
    cases: saved.map(({ title, note, createdAt, contentUntil, input }) => ({
      ...{ title, note, createdAt, contentUntil, by: creator?.email, kind: input.kind },
      ofRow: "outputs" in input && input.outputs.row_id === row!.id && input.outputs.table_id === row!.tableId,
    })),
    ran: ran.map((r) => ({
      wouldHave: r.wouldHave,
      ofCase: "case" in r.trigger && r.trigger.case === saved[0]?.id,
      trial: "trial" in r.trigger && r.trigger.trial,
    })),
    summaries: await at.db
      .select({ email: user.email, on: s.summarizedOn, from: s.summarizedFrom, at: s.summarizedAt })
      .from(s)
      .innerJoin(user, eq(user.id, s.userId)),
    hour: await at.db
      .select({ email: user.email, hour: n.summaryHour, zone: n.summaryTimeZone })
      .from(n)
      .innerJoin(user, eq(user.id, n.userId))
      .where(isNotNull(n.summaryHour)),
    filtered: (await at.db.select().from(triggers).where(eq(triggers.name, "tr6")))[0]!.webhookFiltered,
    held,
    // Of a private conversation: held for its person until they accept.
    proposal: proposal && { notes: proposal.setupNotes, overHold: proposal.items[0]!.overHold, reason: proposal.items[0]!.reason },
    step: step && { notes: step.manager!.notes, overHold: step.manager!.items[0]!.overHold },
  };
}

const linkOf = (done: Awaited<ReturnType<typeof load>>, email: string) => {
  const person = done.people.listed.find((p) => p.email === email);
  if (person?.is !== "invited") throw new Error(`${email} isn't invited`);
  return person.link.split("#")[1]!;
};
const arrives = async (at: Owner, id: string) => {
  await at.db.insert(db.user).values({ id, name: id, email: `${id}@example.com`, emailVerified: true });
  return await signedInAs(at, id);
};

test("teams, saved cases, morning summaries, what a run would have done, filtered deliveries, setup notes and holds come back equal, and a held trigger still held", async () => {
  const first = await source();
  const was = await kept(first);
  expect(was).toMatchObject({
    ...{
      members: [{ team: "Finance" }, { email: BOB }],
      cases: [{ by: BOB, ofRow: true }],
      ran: [{ wouldHave: WOULD, ofCase: true }],
      summaries: [{ email: BOB }],
    },
    ...{
      held: [
        { name: "tr2", by: BOB, byAgent: false },
        { name: "tr6", by: null, byAgent: true },
      ],
      filtered: FILTERED,
      proposal: { notes: NOTES },
    },
  });
  const file = await exported(first);
  const at = await setUp();
  await load(at, file);
  expect(await kept(at)).toEqual(was);
  expect(await differences(file, await exported(at))).toEqual({});
});

test("where another workspace is, a waiting person's place in a team, their summary and the hold they set are theirs as they accept, and a trigger is held meanwhile", async () => {
  const file = await exported(await source());
  const at = await withOthers();
  const done = await load(at, file);
  const [owner] = await at.db.select().from(db.user).where(eq(db.user.id, at.ownerId));
  const before = await kept(at);
  expect(before.members).toEqual([{ team: "Finance", email: owner!.email }]);
  expect(before.summaries).toEqual([]);
  expect(before.held).toMatchObject([
    { name: "tr2", heldAt: HELD, by: null, byAgent: false },
    { name: "tr6", heldAt: HELD, by: null, byAgent: true },
  ]);
  // Its Job's content goes by this install's period, and so does the case.
  const [due] = await at.db
    .select({ case: db.cases.contentUntil, job: runContentUntil })
    .from(db.cases)
    .innerJoin(db.runs, eq(db.runs.id, db.cases.sourceRunId));
  expect(due!.case).toEqual(due!.job);

  // An install in between keeps all of it for them.
  const again = await exported(at);
  await call(router.workspace.acceptInvitation, { token: linkOf(done, BOB) }, { context: await arrives(at, "bob") });
  const after = await kept(at);
  expect(after.members.map((m) => m.email).toSorted()).toEqual([owner!.email, BOB].toSorted());
  expect(after).toMatchObject({
    summaries: [{ email: BOB, on: "2026-03-04", at: HELD }],
    cases: [{ by: BOB }],
    held: [
      { name: "tr2", by: BOB },
      { name: "tr6", by: null },
    ],
  });

  const third = await setUp();
  await load(third, again);
  const there = await kept(third);
  expect(there).toMatchObject({
    summaries: [{ email: BOB }],
    cases: [{ by: BOB }],
    held: [
      { name: "tr2", by: BOB },
      { name: "tr6", by: null, byAgent: true },
    ],
  });
  expect(there.members).toHaveLength(2);
});

test("a hold ended before its person accepts stays ended, and names nobody, there and in a copy", async () => {
  const file = await exported(await source());
  const at = await withOthers();
  const done = await load(at, file);
  const [held] = await at.db.select().from(db.triggers).where(eq(db.triggers.name, "tr2"));
  await call(router.triggers.release, { id: held!.id }, { context: at });
  const again = await exported(at);
  await call(router.workspace.acceptInvitation, { token: linkOf(done, BOB) }, { context: await arrives(at, "bob") });
  const [after] = await at.db.select().from(db.triggers).where(eq(db.triggers.id, held!.id));
  expect(after).toMatchObject({ heldAt: null, heldBy: null });
  const third = await setUp();
  await load(third, again);
  expect((await kept(third)).held).toMatchObject([{ name: "tr6" }]);
});

test("someone who isn't in the workspace is in none of its teams, whatever the file says", async () => {
  const at = await setUp();
  await load(
    at,
    await fixture((given) => {
      Object.assign(given.people[1]!, { role: null, organizationRole: null });
      // Nobody is in a built-in team by name.
      for (const team of given.teams) if (team.builtin === null) team.memberIds = ["p1", "p2"];
    }),
  );
  expect(new Set((await at.db.select().from(db.teamMembers)).map((m) => m.userId))).toEqual(new Set([at.ownerId]));
});

test("a file from before the built-in teams adds none, and one with them keeps theirs and what each team holds", async () => {
  const builtins = async (at: Owner) =>
    (
      await at.db
        .select({ name: db.teams.name, builtin: db.teams.builtin, permission: db.teamPermissions.permission })
        .from(db.teams)
        .leftJoin(db.teamPermissions, eq(db.teamPermissions.teamId, db.teams.id))
        .orderBy(asc(db.teams.name), asc(db.teamPermissions.permission))
    ).map((t) => `${t.name} ${t.builtin} ${t.permission}`);
  const older = await setUp();
  await load(
    older,
    await fixture((given) => {
      given.teams = given.teams.filter((t) => t.builtin === null);
      for (const t of given.teams as Partial<(typeof given.teams)[number]>[]) {
        delete t.builtin;
        delete t.permissions;
      }
    }),
  );
  expect(await builtins(older)).toEqual(["Finance null null", "Support null null"]);
  const now = await setUp();
  await load(now, await fixture());
  expect(await builtins(now)).toEqual([
    ...["Admins admins null", "Finance null null"],
    ...db.PERMISSIONS.toSorted().map((p) => `Managers managers ${p}`),
    ...["Members members null", "Support null null"],
  ]);
});

type Links = (Setup & History)["accounts"];
/** A provider's account of `personId`. */
const link = (given: Setup & History, id: string, personId: string, providerId: string, accountId: string): Links[number] => ({
  ...given.accounts.find((a) => a.providerId === "somewhere")!,
  ...{ id, personId, providerId, accountId },
});
/** Bob with the subject id Carol has at her provider, and her address on a link to a stranger's. */
function forged(given: Setup & History) {
  given.people.push({ ...given.people[1]!, id: "p3", name: "Carol", email: "carol@example.com" });
  given.accounts.push(link(given, "ac8", "p2", "google", "carol-there"), link(given, "ac9", "p3", "google", "stranger-there"));
}
const signIns = async (at: Owner) => {
  const { internalAdapter } = await at.auth.$context;
  const whose = async (accountId: string) => (await internalAdapter.findAccountByKey({ providerId: "google", accountId }))?.userId;
  return { carol: await whose("carol-there"), stranger: await whose("stranger-there") };
};
/** Carol, who has an account here already and signs in with Google. */
async function carol(at: Owner) {
  await at.db.insert(db.user).values({ id: "carol", name: "Carol", email: "carol@example.com" });
  await at.db.insert(db.account).values({ id: "acct_carol_there", userId: "carol", accountId: "carol-there", providerId: "google" });
  return at.db.select().from(db.account).orderBy(asc(db.account.id));
}

test("a forged link gives no sign-in to an account that is here, nor to the one it comes with, on an install that holds nothing else", async () => {
  const at = await setUp();
  await carol(at);
  const done = await load(at, await fixture(forged));
  expect(await signIns(at)).toEqual({ carol: "carol", stranger: undefined });
  expect(await at.db.select().from(db.account).where(eq(db.account.providerId, "google"))).toHaveLength(1);
  expect(done.signInAgain.people.listed).toEqual([{ person: "Bob Example", provider: "Google" }]);
});

test("nor where another workspace is, which takes no way to sign in from a file, whoever accepts", async () => {
  const at = await withOthers();
  const before = await carol(at);
  const done = await load(at, await fixture(forged));
  const context = await signedInAs(at, "carol");
  const accounts = await at.db.select().from(db.account).orderBy(asc(db.account.id));
  expect(accounts.filter((a) => a.providerId === "google")).toEqual(before.filter((a) => a.providerId === "google"));
  await call(router.workspace.acceptInvitation, { token: linkOf(done, "carol@example.com") }, { context });
  await call(router.workspace.registerInvitation, { token: linkOf(done, BOB), email: BOB, name: "Bob", password: "a password of his" }, { context: at });
  expect(await signIns(at)).toEqual({ carol: "carol", stranger: undefined });
  expect((await at.db.select().from(db.account)).filter((a) => a.providerId === "google")).toHaveLength(1);
  expect(done.signInAgain.people.listed).toEqual([]);
});

test("a link moves with its account only where its provider names a person alike to every app, and to one person; any other is said", async () => {
  const at = await setUp();
  const done = await load(
    at,
    await fixture((given) => {
      for (const id of ["p3", "p4"]) given.people.push({ ...given.people[1]!, id, name: id, email: `${id}@example.com` });
      given.accounts.push(
        link(given, "ac5", "p2", "google", "bob-there"),
        link(given, "ac6", "p2", "microsoft", "bob-for-that-app"),
        link(given, "ac7", "p1", "google", "ada-there"),
        // Two who claim to be one.
        link(given, "ac8", "p3", "google", "same"),
        link(given, "ac9", "p4", "google", "same"),
      );
    }),
  );
  const [bob] = await at.db.select().from(db.user).where(eq(db.user.email, BOB));
  const links = await at.db
    .select()
    .from(db.account)
    .where(sql`${db.account.providerId} <> 'credential'`);
  expect(links).toMatchObject([{ userId: bob!.id, providerId: "google", accountId: "bob-there" }]);
  expect(done.signInAgain.people.listed).toEqual([
    { person: "Bob Example", provider: "Microsoft" },
    { person: "p3", provider: "Google" },
    { person: "p4", provider: "Google" },
  ]);
});

test("a Job whose content was removed brings none of its helpers back, whatever the file says", async () => {
  const at = await setUp();
  await load(at, await fixture((given) => void (given.jobs.find((j) => j.id === "j1")!.contentRemovedAt = "2026-03-05T00:00:00.000Z")));
  expect(await at.db.select().from(db.jobHelpers)).toEqual([]);
});

test("a Workspace page of someone who isn't here yet is loaded as everyone's, and theirs once they accept; a Private one waits for them", async () => {
  const at = await withOthers();
  const file = await fixture((given) => {
    given.ownPages.push({ ...given.ownPages[0]!, id: "op2", access: "workspace", title: "Shared" });
  });
  const done = await load(at, file);
  const pages = async () => await at.db.select({ title: db.pages.title, ownerId: db.pages.ownerId }).from(db.pages).where(eq(db.pages.access, "workspace"));
  expect((await pages()).filter((p) => p.title !== "Companies")).toEqual([{ title: "Shared", ownerId: at.ownerId }]);
  expect(await at.db.select().from(db.pages).where(eq(db.pages.title, "Mine"))).toEqual([]);
  await call(router.workspace.acceptInvitation, { token: linkOf(done, BOB) }, { context: await arrives(at, "bob") });
  expect((await pages()).filter((p) => p.title !== "Companies")).toEqual([{ title: "Shared", ownerId: "bob" }]);
  expect(await at.db.select({ ownerId: db.pages.ownerId }).from(db.pages).where(eq(db.pages.title, "Mine"))).toEqual([{ ownerId: "bob" }]);
});
