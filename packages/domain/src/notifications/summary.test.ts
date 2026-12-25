import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { WebPushError } from "web-push";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  agents,
  emailSends,
  morningSummaries,
  notificationSettings,
  organizationMembers,
  pushSubscriptions,
  questions,
  runs,
  triggers,
  user,
  workspaceMembers,
} from "../db/schema.ts";
import { inScope, setTenancy, shared, SYSTEM, type Tenancy } from "../db/scope.ts";
import { subscriptionKeysAad } from "../push/keys.ts";
import { PushSender, type Send, SUMMARIES_AT_ONCE, TIMEOUT_MS } from "../push/sender.ts";
import { router } from "../rpc/router.ts";
import { harnessIn, ownerContext, personContext, recordScopes, secondWorkspace } from "../runners/test-support.ts";

// A person's morning summary: when it goes, once, and what it carries. It runs on a PostgreSQL server too (`DISPAND_TEST_DATABASE_URL`).

const HOUR = 3_600_000;
/** A winter day in Paris, an hour ahead of UTC. */
const paris = (time: string, day = "2026-03-10") => new Date(`${day}T${time}:00+01:00`);
const TEXT = "Your morning summary is ready.";
const SECRET = "Should we ship the order to Example Street?";

/** Bob, a member with a phone, who chose 8:00 in Paris, Clerk his agent, and what reached push and e-mail. */
async function setup() {
  const owner = await ownerContext();
  const bob = await personContext(owner, "user_bob", "member");
  const { db, workspaceId } = owner;
  const agentIn = async (at: string, id: string) => {
    const { harnessId } = await harnessIn(db, at, owner.ownerId);
    await db.insert(agents).values({ id, workspaceId: at, ownerId: "user_bob", harnessId, name: "Clerk", systemPrompt: "" });
  };
  await agentIn(workspaceId, "agent_clerk");
  await db
    .insert(triggers)
    .values({ id: "trg_a", agentId: "agent_clerk", kind: "manual", name: "Every morning", config: { kind: "manual", placement: "button" } });
  const subscribe = async (device = "phone", ownerId = "user_bob", language: "en" | "fr" = "en") => {
    const endpoint = `https://push.example.com/${device}`;
    const keys = owner.secrets.seal(JSON.stringify({ p256dh: "k", auth: "a" }), subscriptionKeysAad(endpoint));
    await db.insert(pushSubscriptions).values({ id: `push_${device}`, ownerId, endpoint, keys, label: "Phone", language });
    return endpoint;
  };
  await subscribe();
  const choose = (context: { ownerId: string }, over: Record<string, unknown> = {}) =>
    call(
      router.notifications.update,
      { summaryHour: 8, summaryTimeZone: "Europe/Paris", ...over },
      { context: { ...(context as typeof bob), noticeEmail: async () => {} } },
    );
  await choose(bob);
  /** A Job of Bob's a schedule started. */
  const job = (id: string, at: Date, over: Partial<typeof runs.$inferInsert> = {}) =>
    db.insert(runs).values({
      id,
      workspaceId,
      ownerId: "user_bob",
      source: "agent",
      agentId: "agent_clerk",
      triggerId: "trg_a",
      version: 0,
      status: "succeeded",
      cause: { kind: "schedule", scheduledFor: at.toISOString(), depth: 0 },
      trigger: { type: "schedule", scheduledFor: at.toISOString() },
      createdAt: at,
      ...over,
    });
  const sent: { endpoint: string; payload: unknown }[] = [];
  const failing = new Map<string, number>();
  const send = vi.fn<Send>(async ({ endpoint }, payload) => {
    const status = failing.get(endpoint);
    if (status) throw new WebPushError("refused", status, {}, "", endpoint);
    sent.push({ endpoint, payload: JSON.parse(payload) });
  });
  const mails: { to: string; subject: string; text: string }[] = [];
  const mail = vi.fn(async (m: { to: string; subject: string; text: string }) => void mails.push(m));
  const sender = (withMail = false, over = db) => {
    const s = new PushSender(over, owner.engine, owner.secrets, {
      subject: "mailto:push@example.com",
      send,
      ...(withMail ? { email: { send: mail, appUrl: "https://dispand.example.com" } } : {}),
    });
    onTestFinished(() => s.stop());
    return s;
  };
  const s = sender();
  const rows = () => db.select().from(morningSummaries).where(eq(morningSummaries.userId, "user_bob"));
  return {
    owner,
    bob,
    db,
    workspaceId,
    agentIn,
    subscribe,
    choose,
    job,
    sent,
    send,
    failing,
    mails,
    mail,
    sender,
    sweep: (now: Date) => s.summarize(() => now),
    rows,
  };
}

const summaryOf = (workspaceId: string) => ({ kind: "summary", text: TEXT, itemId: workspaceId });

test("goes once at the hour in the person's zone, not before and not again that day, then the next morning since the last one", async () => {
  const { workspaceId, job, sent, sweep, rows } = await setup();
  await job("run_1", paris("03:00"));
  await sweep(paris("07:59"));
  expect(sent).toEqual([]);
  await sweep(paris("08:00"));
  await sweep(paris("08:01"));
  await sweep(paris("10:30"));
  expect(sent).toHaveLength(1);
  expect(await rows()).toEqual([
    { workspaceId, userId: "user_bob", summarizedOn: "2026-03-10", summarizedFrom: paris("08:00", "2026-03-09"), summarizedAt: paris("08:00") },
  ]);
  await job("run_2", paris("12:00"));
  await sweep(paris("08:02", "2026-03-11"));
  expect(sent).toHaveLength(2);
  expect((await rows())[0]).toMatchObject({ summarizedOn: "2026-03-11", summarizedFrom: paris("08:00"), summarizedAt: paris("08:02", "2026-03-11") });
});

test("the push is exactly the kind, the sentence and the workspace's opaque id, in the person's language", async () => {
  const { owner, db, workspaceId, job, subscribe, sent, sweep } = await setup();
  const laptop = await subscribe("laptop", "user_bob", "fr");
  await job("run_1", paris("03:00"), { status: "failed", error: SECRET });
  await sweep(paris("08:00"));
  expect(sent).toHaveLength(2);
  expect(sent.find((s) => s.endpoint !== laptop)!.payload).toEqual({ kind: "summary", text: "Your morning summary is ready.", itemId: workspaceId });
  expect(sent.find((s) => s.endpoint === laptop)!.payload).toEqual({ kind: "summary", text: "Votre résumé du matin est prêt.", itemId: workspaceId });
  expect(JSON.stringify(sent)).not.toMatch(/Clerk|Ship|Every morning/);
  expect(await db.select().from(morningSummaries).where(eq(morningSummaries.userId, owner.ownerId))).toEqual([]);
});

test("nothing to say sends nothing and keeps the day's claim, and the next summary starts where the last one ended", async () => {
  const { workspaceId, job, sent, sweep, rows } = await setup();
  await sweep(paris("08:00"));
  expect(sent).toEqual([]);
  expect(await rows()).toEqual([{ workspaceId, userId: "user_bob", summarizedOn: "2026-03-10", summarizedFrom: null, summarizedAt: paris("08:00") }]);
  // It came after the claim: tomorrow's.
  await job("run_1", paris("08:30"));
  await sweep(paris("09:00"));
  expect(sent).toEqual([]);
  await sweep(paris("08:05", "2026-03-11"));
  expect(sent).toHaveLength(1);
  expect((await rows())[0]).toMatchObject({ summarizedFrom: paris("08:00"), summarizedAt: paris("08:05", "2026-03-11") });
});

test("a Question that moves on, or something waiting in the Inbox, is something to say", async () => {
  const { db, job, sent, sweep } = await setup();
  await job("run_asks", paris("08:00", "2026-02-01"), { status: "waiting" });
  await db.insert(questions).values({
    id: "q_1",
    runId: "run_asks",
    ownerId: "user_bob",
    addresseeId: "user_bob",
    placement: "notifications",
    kind: "approval",
    payload: { kind: "permission", toolName: "Bash", input: { command: SECRET }, canAlwaysAllow: false },
    status: "pending",
  });
  await sweep(paris("08:00"));
  expect(sent.map((s) => s.payload)).toEqual([expect.objectContaining({ kind: "summary", text: TEXT })]);
});

test("past 11:00 the day is skipped, and one chosen at 11:00 has until noon", async () => {
  const { bob, choose, job, sent, sweep, rows } = await setup();
  await job("run_1", paris("03:00"));
  await sweep(paris("11:00"));
  expect(sent).toEqual([]);
  expect(await rows()).toEqual([]);
  await choose(bob, { summaryHour: 11 });
  await sweep(paris("10:59"));
  await sweep(paris("12:00"));
  expect(sent).toEqual([]);
  await sweep(paris("11:00"));
  expect(sent).toHaveLength(1);
});

test("one for each workspace, the organization's owner included, who has no membership row", async () => {
  const { owner, workspaceId, agentIn, subscribe, choose, job, sent, sweep } = await setup();
  const { a, b } = await secondWorkspace(owner);
  await agentIn(b.workspaceId, "agent_b");
  await choose(a);
  await owner.db.delete(notificationSettings).where(eq(notificationSettings.userId, "user_bob"));
  await subscribe("owner", owner.ownerId);
  await job("run_a", paris("03:00"), { ownerId: owner.ownerId });
  await job("run_b", paris("04:00"), { ownerId: owner.ownerId, workspaceId: b.workspaceId, agentId: "agent_b", triggerId: null });
  await sweep(paris("08:00"));
  await sweep(paris("08:01"));
  expect(sent.map((s) => s.payload)).toHaveLength(2);
  expect(sent.map((s) => s.payload)).toEqual(expect.arrayContaining([summaryOf(workspaceId), summaryOf(b.workspaceId)]));
});

test("by e-mail only where the install sends it, the person turned it on and their address is verified; it leaves the hourly limit alone", async () => {
  const { bob, db, workspaceId, choose, job, mails, sent, sender } = await setup();
  await job("run_1", paris("03:00"), { status: "failed", error: SECRET });
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, "user_bob"));
  // Off.
  await sender(true).summarize(() => paris("08:00"));
  expect(mails).toEqual([]);
  expect(sent).toHaveLength(1);
  const again = () => db.delete(morningSummaries);
  await choose(bob, { email: true, push: false });
  // The hourly e-mail's claim, in this workspace: a summary never takes it nor moves it.
  const sentAt = new Date();
  await db.insert(emailSends).values({ userId: "user_bob", workspaceId, sentAt });
  // On, but this install sends none.
  await again();
  await sender(false).summarize(() => paris("08:00"));
  expect(mails).toEqual([]);
  // On, but no longer verified.
  await again();
  await db.update(user).set({ emailVerified: false }).where(eq(user.id, "user_bob"));
  await sender(true).summarize(() => paris("08:00"));
  expect(mails).toEqual([]);
  await again();
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, "user_bob"));
  await sender(true).summarize(() => paris("08:00"));
  expect(mails).toEqual([
    {
      to: "user_bob@example.com",
      subject: TEXT,
      text: [
        TEXT,
        "",
        `https://dispand.example.com/summary?w=${workspaceId}`,
        "",
        "You get this e-mail because e-mail notifications are on in Your profile. Turn them off there: https://dispand.example.com/profile#notifications",
        "Replies to this address aren't read.",
      ].join("\n"),
    },
  ]);
  // Push is off: only the first summary went to the phone.
  expect(sent).toHaveLength(1);
  expect(await db.select({ sentAt: emailSends.sentAt }).from(emailSends)).toEqual([{ sentAt }]);
});

test("a failed send gives the claim back, so the next sweep tries again with the same period", async () => {
  const { failing, job, sent, sweep, rows } = await setup();
  await job("run_0", paris("03:00", "2026-03-09"));
  await sweep(paris("08:00", "2026-03-09"));
  const before = await rows();
  await job("run_1", paris("03:00"));
  failing.set("https://push.example.com/phone", 500);
  await sweep(paris("08:00"));
  expect(sent).toHaveLength(1);
  expect(await rows()).toEqual(before);
  failing.clear();
  await sweep(paris("08:01"));
  expect(sent).toHaveLength(2);
  expect((await rows())[0]).toMatchObject({ summarizedOn: "2026-03-10", summarizedFrom: paris("08:00", "2026-03-09") });
});

test("a first summary that couldn't go keeps where its period starts, and has none for its page", async () => {
  const { bob, workspaceId, failing, job, sent, sweep, rows } = await setup();
  await job("run_1", paris("03:00"));
  failing.set("https://push.example.com/phone", 500);
  await sweep(paris("08:00"));
  expect(await rows()).toEqual([
    { workspaceId, userId: "user_bob", summarizedOn: "2026-03-09", summarizedFrom: null, summarizedAt: paris("08:00", "2026-03-09") },
  ]);
  expect(await call(router.questions.summary, undefined, { context: bob })).toBeNull();
  failing.clear();
  await sweep(paris("08:01"));
  expect(sent).toHaveLength(1);
  expect((await rows())[0]).toMatchObject({ summarizedOn: "2026-03-10", summarizedFrom: paris("08:00", "2026-03-09"), summarizedAt: paris("08:01") });
});

/** How many Jobs the page of Bob's last summary counts. */
async function jobsCounted(bob: Awaited<ReturnType<typeof setup>>["bob"]) {
  const period = await call(router.questions.summary, undefined, { context: bob });
  return (await call(router.questions.away, { ...period!, timeZone: "Europe/Paris" }, { context: bob })).jobs.totals.jobs;
}

test("a first summary refused all morning leaves its period to the next day's, which counts both days' Jobs", async () => {
  const { bob, failing, job, sent, sweep, rows } = await setup();
  await job("run_1", paris("03:00"));
  failing.set("https://push.example.com/phone", 503);
  for (const time of ["08:00", "08:01", "09:30", "10:59", "11:00"]) await sweep(paris(time));
  expect(sent).toEqual([]);
  failing.clear();
  await job("run_2", paris("12:00"));
  await sweep(paris("08:00", "2026-03-11"));
  expect(sent).toHaveLength(1);
  expect((await rows())[0]).toMatchObject({ summarizedFrom: paris("08:00", "2026-03-09"), summarizedAt: paris("08:00", "2026-03-11") });
  expect(await jobsCounted(bob)).toBe(2);
});

test("nothing to say, then a day refused: the third day's summary covers the last two", async () => {
  const { bob, failing, job, sent, sweep, rows } = await setup();
  await sweep(paris("08:00"));
  await job("run_2", paris("12:00"));
  failing.set("https://push.example.com/phone", 503);
  for (const time of ["08:00", "08:01", "10:59"]) await sweep(paris(time, "2026-03-11"));
  expect(sent).toEqual([]);
  failing.clear();
  await job("run_3", paris("12:00", "2026-03-11"));
  await sweep(paris("08:00", "2026-03-12"));
  expect(sent).toHaveLength(1);
  expect((await rows())[0]).toMatchObject({ summarizedFrom: paris("08:00"), summarizedAt: paris("08:00", "2026-03-12") });
  expect(await jobsCounted(bob)).toBe(2);
});

test("one device reached is enough: the one that failed doesn't make the other ring twice", async () => {
  const { subscribe, failing, job, sent, sweep } = await setup();
  const laptop = await subscribe("laptop");
  await job("run_1", paris("03:00"));
  failing.set(laptop, 500);
  await sweep(paris("08:00"));
  failing.clear();
  await sweep(paris("08:01"));
  expect(sent.map((s) => s.endpoint)).toEqual(["https://push.example.com/phone"]);
});

test("a device the push service no longer knows is deleted, and isn't tried again", async () => {
  const { db, failing, job, send, sweep } = await setup();
  await job("run_1", paris("03:00"));
  failing.set("https://push.example.com/phone", 410);
  await sweep(paris("08:00"));
  await sweep(paris("08:01"));
  expect(send).toHaveBeenCalledTimes(1);
  expect(await db.select().from(pushSubscriptions)).toEqual([]);
});

test.each(["its only device is gone", "there is no device"])("a summary that reached nobody, as %s, leaves its period to the next one", async (why) => {
  const { db, subscribe, failing, job, sent, sweep, rows } = await setup();
  if (why === "there is no device") await db.delete(pushSubscriptions);
  else failing.set("https://push.example.com/phone", 410);
  await job("run_1", paris("03:00"), { status: "failed", error: SECRET });
  await sweep(paris("08:00"));
  expect(sent).toEqual([]);
  // The day stays taken, though a device comes back meanwhile, and the page has no summary to show.
  failing.clear();
  await subscribe("laptop");
  await sweep(paris("08:01"));
  expect(sent).toEqual([]);
  expect((await rows())[0]).toMatchObject({ summarizedOn: "2026-03-10", summarizedFrom: null });
  await sweep(paris("08:05", "2026-03-11"));
  expect(sent).toHaveLength(1);
  expect((await rows())[0]).toMatchObject({ summarizedFrom: paris("08:00", "2026-03-09"), summarizedAt: paris("08:05", "2026-03-11") });
});

test("a summary that reached nobody keeps the last period that did, for its page and for the next one", async () => {
  const { failing, subscribe, job, sent, sweep, rows } = await setup();
  await job("run_0", paris("03:00", "2026-03-09"));
  await sweep(paris("08:00", "2026-03-09"));
  const [before] = await rows();
  await job("run_1", paris("03:00"));
  failing.set("https://push.example.com/phone", 410);
  await sweep(paris("08:00"));
  expect(await rows()).toEqual([{ ...before, summarizedOn: "2026-03-10" }]);
  await subscribe("laptop");
  await sweep(paris("08:00", "2026-03-11"));
  expect(sent).toHaveLength(2);
  expect((await rows())[0]).toMatchObject({ summarizedFrom: paris("08:00", "2026-03-09") });
});

/** Bob hears by e-mail only, from a mailer that fails with `error` after `accepts` or not. */
async function byMail(error: Error, accepts: boolean) {
  const all = await setup();
  const { bob, db, choose, job, mails, mail } = all;
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, "user_bob"));
  await choose(bob, { email: true, push: false });
  await job("run_1", paris("03:00"));
  mail.mockImplementation(async (m) => {
    if (accepts) mails.push(m);
    throw error;
  });
  return all;
}

test("an e-mail accepted, then reported as failed, isn't sent again that day, and the next summary covers its period", async () => {
  const { mails, mail, sender, rows } = await byMail(new Error("socket hang up"), true);
  const s = sender(true);
  for (const time of ["08:00", "08:01", "08:02", "08:03", "08:04"]) await s.summarize(() => paris(time));
  expect(mails).toHaveLength(1);
  expect(await rows()).toMatchObject([{ summarizedOn: "2026-03-10", summarizedFrom: null }]);
  mail.mockImplementation(async (m) => void mails.push(m));
  await s.summarize(() => paris("08:05", "2026-03-11"));
  expect(mails).toHaveLength(2);
  expect((await rows())[0]).toMatchObject({ summarizedFrom: paris("08:00", "2026-03-09") });
});

test("two sweeps racing on a mailer that accepts, then fails, send one e-mail", async () => {
  const { mails, sender } = await byMail(new Error("socket hang up"), true);
  const both = Array.from({ length: 6 }, () => sender(true));
  await Promise.all(both.map((s) => s.summarize(() => paris("08:00"))));
  await Promise.all(both.map((s) => s.summarize(() => paris("08:01"))));
  expect(mails).toHaveLength(1);
});

test("an e-mail the mailer says it refused is tried again on the next sweep", async () => {
  const { mails, mail, sender, rows } = await byMail(Object.assign(new Error("no such mailbox"), { refused: true }), false);
  const s = sender(true);
  await s.summarize(() => paris("08:00"));
  expect(await rows()).toMatchObject([{ summarizedOn: "2026-03-09", summarizedFrom: null, summarizedAt: paris("08:00", "2026-03-09") }]);
  mail.mockImplementation(async (m) => void mails.push(m));
  await s.summarize(() => paris("08:01"));
  expect(mails).toHaveLength(1);
});

test("a mailer that never answers holds up one sweep only: the next person due gets theirs, and the first isn't sent again that day", async () => {
  const { owner, db, choose, subscribe, job, mail, sent, sender, rows } = await byMail(new Error("unused"), false);
  await choose(await personContext(owner, "user_later", "member"), { summaryHour: 9 });
  await subscribe("later", "user_later");
  await job("run_later", paris("03:00"), { ownerId: "user_later" });
  mail.mockImplementation(() => new Promise<never>(() => {}));
  const s = sender(true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const sweep = s.summarize(() => paris("08:00"));
  while (mail.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
  vi.advanceTimersByTime(TIMEOUT_MS);
  vi.useRealTimers();
  await sweep;
  expect(await rows()).toMatchObject([{ summarizedOn: "2026-03-10", summarizedFrom: null, summarizedAt: paris("08:00", "2026-03-09") }]);
  await s.summarize(() => paris("09:00"));
  expect(sent.map((p) => p.endpoint)).toEqual(["https://push.example.com/later"]);
  expect(mail).toHaveBeenCalledTimes(1);
  expect(await db.select().from(morningSummaries)).toHaveLength(2);
});

test("a push with no clear answer isn't sent again that day, even where another device refused it", async () => {
  const { subscribe, job, send, sweep, rows } = await setup();
  const laptop = await subscribe("laptop");
  await job("run_1", paris("03:00"));
  send.mockImplementation(async ({ endpoint }) => {
    throw endpoint === laptop ? new WebPushError("refused", 500, {}, "", endpoint) : new DOMException("timed out", "TimeoutError");
  });
  await sweep(paris("08:00"));
  await sweep(paris("08:01"));
  expect(send).toHaveBeenCalledTimes(2);
  expect(await rows()).toMatchObject([{ summarizedOn: "2026-03-10", summarizedFrom: null }]);
});

test("the hour is the clock's on the day the clocks change", async () => {
  const { job, sent, sweep, rows } = await setup();
  // Paris goes to summer time on 29 March 2026: 8:00 is 06:00 UTC that day, 07:00 the day before.
  await job("run_1", new Date("2026-03-27T12:00:00Z"));
  await sweep(new Date("2026-03-28T06:59:00Z"));
  expect(sent).toEqual([]);
  await sweep(new Date("2026-03-28T07:00:00Z"));
  expect(sent).toHaveLength(1);
  await job("run_2", new Date("2026-03-28T12:00:00Z"));
  await sweep(new Date("2026-03-29T05:59:00Z"));
  expect(sent).toHaveLength(1);
  await sweep(new Date("2026-03-29T06:00:00Z"));
  expect(sent).toHaveLength(2);
  expect((await rows())[0]!.summarizedOn).toBe("2026-03-29");
});

test("a zone changed to one still on the day before doesn't make a second summary of the day", async () => {
  const { bob, choose, job, sent, sweep } = await setup();
  await choose(bob, { summaryTimeZone: "Pacific/Auckland" });
  await job("run_1", new Date("2026-03-09T10:00:00Z"));
  // 8:00 on 10 March in Auckland.
  await sweep(new Date("2026-03-09T19:00:00Z"));
  expect(sent).toHaveLength(1);
  await choose(bob, { summaryTimeZone: "Pacific/Honolulu" });
  // 9:01 on 9 March in Honolulu.
  await sweep(new Date("2026-03-09T19:01:00Z"));
  expect(sent).toHaveLength(1);
});

test("a person removed from the workspace, a reader there, or who turned it off, gets nothing", async () => {
  const { bob, db, choose, job, send, sweep, rows } = await setup();
  await job("run_1", paris("03:00"));
  await choose(bob, { summaryHour: null });
  await sweep(paris("08:00"));
  await choose(bob);
  await db.update(workspaceMembers).set({ role: "reader" }).where(eq(workspaceMembers.userId, "user_bob"));
  await sweep(paris("08:00"));
  await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "user_bob"));
  await sweep(paris("08:00"));
  await db.delete(organizationMembers).where(and(eq(organizationMembers.userId, "user_bob")));
  await sweep(paris("08:00"));
  expect(send).not.toHaveBeenCalled();
  expect(await rows()).toEqual([]);
});

test("two sweeps racing send once", async () => {
  const { job, sent, sender } = await setup();
  await job("run_1", paris("03:00"));
  // Two apps on one database, each with its own sender: neither waits for the other but in the database.
  const both = Array.from({ length: 6 }, () => sender());
  await Promise.all(both.map((s) => s.summarize(() => paris("08:00"))));
  expect(sent).toHaveLength(1);
  // And with a summary the day before, when the row is there.
  await job("run_2", paris("12:00"));
  await Promise.all(both.map((s) => s.summarize(() => paris("08:00", "2026-03-11"))));
  expect(sent).toHaveLength(2);
});

/** An answer that comes only at `release`. */
function gate() {
  let release = () => {};
  const answered = new Promise<void>((resolve) => (release = resolve));
  return { answered, release };
}

/** Enough people due at 8:00 in Paris that one more than goes at once waits its turn, and a push service that answers no one until `release`. */
async function crowded() {
  const all = await setup();
  const { owner, choose, subscribe, job, send } = all;
  await job("run_1", paris("03:00"));
  for (let i = 0; i < SUMMARIES_AT_ONCE; i++) {
    const id = `user_${i}`;
    await choose(await personContext(owner, id, "member"));
    await subscribe(`phone_${i}`, id);
    await job(`run_of_${i}`, paris("03:00"), { ownerId: id });
  }
  const { answered, release } = gate();
  send.mockImplementation(() => answered);
  const claims = () => all.db.select().from(morningSummaries);
  const allAtOnce = () => vi.waitFor(() => expect(send).toHaveBeenCalledTimes(SUMMARIES_AT_ONCE));
  return { ...all, claims, allAtOnce, release };
}

test("a few people are sent theirs at once, so a push service that hangs holds up only those", async () => {
  const { sender, send, claims, allAtOnce, release } = await crowded();
  const sweep = sender().summarize(() => paris("08:00"));
  await allAtOnce();
  expect(await claims()).toHaveLength(SUMMARIES_AT_ONCE);
  release();
  await sweep;
  expect(send).toHaveBeenCalledTimes(SUMMARIES_AT_ONCE + 1);
});

test("a tick while a sweep still sends is skipped, not queued", async () => {
  const { owner, choose, subscribe, job, send, sender } = await setup();
  await choose(await personContext(owner, "user_later", "member"), { summaryHour: 9 });
  await subscribe("later", "user_later");
  await job("run_1", paris("03:00"));
  await job("run_later", paris("03:00"), { ownerId: "user_later" });
  const { answered, release } = gate();
  send.mockImplementation(() => answered);
  const s = sender();
  const sweep = s.summarize(() => paris("08:00"));
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const tick = s.summarize(() => paris("09:00"));
  release();
  await Promise.all([sweep, tick]);
  expect(send).toHaveBeenCalledTimes(1);
  await s.summarize(() => paris("09:01"));
  expect(send).toHaveBeenCalledTimes(2);
});

test("a sweep held up until the cutoff claims nobody more", async () => {
  const { sender, send, claims, allAtOnce, release } = await crowded();
  let now = paris("10:59");
  const sweep = sender().summarize(() => now);
  await allAtOnce();
  now = paris("11:00");
  release();
  await sweep;
  expect(send).toHaveBeenCalledTimes(SUMMARIES_AT_ONCE);
  expect(await claims()).toHaveLength(SUMMARIES_AT_ONCE);
});

test("stopped during a sweep, the sender waits for what is being sent and claims nobody more", async () => {
  const { sender, send, claims, allAtOnce, release } = await crowded();
  const s = sender();
  const sweep = s.summarize(() => paris("08:00"));
  await allAtOnce();
  const stopped = s.stop();
  release();
  await Promise.all([stopped, sweep]);
  expect(send).toHaveBeenCalledTimes(SUMMARIES_AT_ONCE);
  expect(await claims()).toHaveLength(SUMMARIES_AT_ONCE);
});

test("under a tenancy that splits work by workspace, each is claimed in its own scope, never under SYSTEM", { tags: ["pglite-only"] }, async () => {
  const { db, workspaceId, job, sent, sender } = await setup();
  await job("run_1", paris("03:00"));
  const splitting: Tenancy = {
    each: async (at, scopes, work) => {
      for (const scope of await scopes(at)) await inScope(scope, work);
    },
    forRun: shared.forRun,
  };
  const recorder = await recordScopes(db);
  setTenancy(recorder.db, splitting);
  onTestFinished(() => setTenancy(recorder.db, shared));
  await inScope(SYSTEM, () => sender(false, recorder.db).summarize(() => paris("08:00")));
  expect(sent).toHaveLength(1);
  const writes = recorder.statements.filter((s) => /^\s*(insert|update|delete)\b/i.test(s.sql));
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.map((s) => (s.scope === SYSTEM ? "SYSTEM" : s.scope.workspaceId))).toEqual(writes.map(() => workspaceId));
});

test("started, the sender sweeps by itself every minute", async () => {
  const { sender } = await setup();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => void vi.useRealTimers());
  const s = sender();
  const sweep = vi.spyOn(s, "summarize").mockResolvedValue();
  s.start();
  vi.advanceTimersByTime(60_000);
  await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(1));
  await s.stop();
  vi.advanceTimersByTime(120_000);
  expect(sweep).toHaveBeenCalledTimes(1);
});

test("the hour and zone: 5:00 to 11:00, a zone that exists, never an hour without one", async () => {
  const { bob, choose } = await setup();
  for (const bad of [{ summaryHour: 4 }, { summaryHour: 12 }, { summaryHour: 8.5 }, { summaryTimeZone: "Mars/Olympus" }, { summaryTimeZone: undefined }])
    await expect(choose(bob, bad), JSON.stringify(bad)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await call(router.notifications.get, undefined, { context: bob })).toMatchObject({ summaryHour: 8, summaryTimeZone: "Europe/Paris" });
  expect(await call(router.notifications.update, { summaryTimeZone: "America/New_York" }, { context: bob })).toMatchObject({
    summaryHour: 8,
    summaryTimeZone: "America/New_York",
  });
});

test("questions.summary: the person's own last period in the workspace, none before their first, never a Job's", async () => {
  const { owner, bob, job, sweep } = await setup();
  const read = (context: typeof bob) => call(router.questions.summary, undefined, { context });
  expect(await read(bob)).toBeNull();
  await job("run_1", paris("03:00"));
  await sweep(paris("08:00"));
  expect(await read(bob)).toEqual({ since: new Date(paris("08:00").getTime() - 24 * HOUR), until: paris("08:00") });
  expect(await read(owner)).toBeNull();
  const asJob = { runId: "run_1", ownerId: "user_bob", workspaceId: bob.workspaceId, agentId: "agent_clerk" };
  await expect(read({ ...bob, job: asJob } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
});

test("its telemetry holds counts only", async () => {
  const { captureTelemetry } = await import("../telemetry/testing.ts");
  const telemetry = await captureTelemetry();
  onTestFinished(() => telemetry.stop());
  const { job, sweep } = await setup();
  await job("run_1", paris("03:00"));
  await sweep(paris("08:00"));
  expect((await telemetry.metrics()).filter((m) => m.name === "dispand.push.sent").map((m) => m.attributes)).toEqual([{ "dispand.result": "sent" }]);
  const all = await telemetry.all();
  expect(all).toContain("push.summaries");
  expect(all).not.toContain("Clerk");
  expect(all).not.toContain("morning summary");
});
