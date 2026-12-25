import { call } from "@orpc/server";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, pollItems, polls, triggers, workspaceMembers } from "../db/schema.ts";
import type { JobIdentity } from "../platform/call.ts";
import { inUse } from "../plugins/closure.ts";
import { router } from "../rpc/router.ts";
import { type Ids, readBy, readByJob, READERS, telling } from "../rpc/test-support.ts";
import { kit, MINUTE, privateMail, type PrivateMail } from "./test-support-private.ts";
import { receiveDelivery } from "./webhooks.ts";

// What a trigger took in while it was private reaches the person whose it was then, and starts no Job, whatever becomes of the trigger
// (`history.ts`). `READERS` is every procedure that could tell of it, and `readByJob` every tool: a new one fails
// `conversation-readers.test.ts` until it is there.

const WORD = "orchid";
/** Sizes and counts no other row has. */
const [FOUND, BYTES] = [98_700_001, 98_700_002];

const receive = async (s: PrivateMail, path: string, key: string, at = s.time.now()) => {
  const body = { body: `{"about":"${key}"}`, raw: Buffer.from("{}"), signatures: {} as never, bytes: BYTES, contentType: "application/json", key };
  return receiveDelivery(s.db, s.owner.secrets, { secret: path.replace("/hooks/", ""), ...body }, at);
};

/**
 * Pat's private poll and webhook, each with an item that started a Job and one that waits at a budget, both of the plugin "Kit"; the last
 * poll failed. Pat manages the workspace here, so that what only a manager reads tells them of theirs.
 */
async function setup() {
  const s = await privateMail();
  const { db, owner } = s;
  await db.update(workspaceMembers).set({ role: "manager" }).where(eq(workspaceMembers.userId, "pat"));
  const [poll, hook] = [await s.make(s.pat, s.poll("mail")), await s.make(s.pat, s.CONFIGS.webhook)];
  for (const { id } of [poll, hook]) await s.update(s.pat, id, { rateCap: 1 });
  const { path } = await call(router.triggers.replaceUrl, { id: hook.id }, { context: s.pat });
  // Its URL's time is no delivery's.
  s.time.add(MINUTE);
  await s.scheduler.tick();
  s.mailbox.push({ id: `${WORD}-1` }, { id: `${WORD}-2` });
  for (const n of [1, 2]) await receive(s, path, `${WORD}-${n}`);
  for (let i = 0; i < 2; i++) {
    s.time.add(6 * MINUTE);
    await s.scheduler.tick();
  }
  const theirs = [poll.id, hook.id];
  const waiting = and(inArray(pollItems.triggerId, theirs), eq(pollItems.status, "deferred"));
  await db
    .update(pollItems)
    .set({ heldBy: { scope: "workspace", period: "month" } as never, message: `Waits: ${WORD}` })
    .where(waiting);
  expect(await db.select().from(pollItems).where(waiting)).toHaveLength(2);
  const last = (await s.lastPoll(poll.id))!;
  await db
    .update(polls)
    .set({ status: "failed", message: `Failed: ${WORD}`, found: FOUND, fresh: FOUND })
    .where(eq(polls.id, last.id));
  await db
    .update(audit)
    .set({ details: sql`${audit.details} || ${JSON.stringify({ found: FOUND })}::jsonb` })
    .where(eq(audit.action, "poll.run"));
  const pluginId = await kit(s, ...theirs);
  const button = await s.make(s.mia, s.CONFIGS.button, { access: "workspace" });
  const start = async (by: typeof s.pat): Promise<JobIdentity> => {
    const { runId } = await call(router.jobs.start, { triggerId: button.id }, { context: by });
    return { runId, ownerId: by.ownerId, workspaceId: owner.workspaceId, agentId: s.agent.id };
  };
  const jobs = [await start(s.pat), await start(s.sam), await start(s.mia)];
  await owner.engine.idle();
  const privateJobs = (await Promise.all(theirs.map((id) => s.jobsOf(id)))).flat().map((r) => r.id);
  expect(privateJobs).toHaveLength(2);
  const given: Ids = {
    ...{ agents: [s.agent.id], runs: privateJobs, questions: [], artifacts: [], harnessId: s.harnessId, runnerId: `runner_${s.harnessId}` },
    ...{ triggers: theirs, plugins: [pluginId], words: [WORD] },
  };
  // When each came, too.
  const [items, records] = [await db.select().from(pollItems), await db.select().from(polls)];
  const times = [...new Set([...items.map((i) => i.firstSeen), ...records.map((p) => p.at)].map((at) => at.toISOString()))];
  return {
    ...s,
    pluginId,
    polling: poll,
    hook,
    path,
    theirs,
    jobs,
    privateJobs,
    times,
    marks: [WORD, String(FOUND), String(BYTES), ...times],
    asked: { owner, given, files: [] },
  };
}

const NEXT: Record<string, (s: PrivateMail, id: string) => Promise<unknown>> = {
  "after its owner opens it": () => Promise.resolve(),
  "after someone takes it over": (s, id) => s.update(s.sam, id, { takeOver: true }),
  "after someone takes it over and makes it private, in one save": (s, id) => s.update(s.sam, id, { takeOver: true, access: "private" }),
  "after someone takes it over, then makes it private": async (s, id) => {
    await s.update(s.sam, id, { takeOver: true });
    await s.update(s.sam, id, { access: "private" });
  },
};

test.each(Object.entries(NEXT))(
  "what a trigger took in while private is told by no procedure or tool to anyone but whose it was, and starts no Job, %s",
  { timeout: 180_000 },
  async (_, next) => {
    const s = await setup();
    // Each is there to be found: its owner finds it by every procedure that tells of it.
    const his = await readBy(s.asked, s.pat);
    const tells = (mark: string) => new Set(telling(his, [mark]).map((name) => name.split(" ")[0]));
    for (const path of ["triggers.get", "triggers.list", "runs.get", "system.status"]) expect(tells(WORD), path).toContain(path);
    for (const path of ["triggers.get", "triggers.list", "audit.list"]) expect(tells(String(FOUND)), path).toContain(path);
    expect(tells(String(BYTES))).toContain("audit.list");
    expect(s.times.some((at) => tells(at).has("spending.waits"))).toBe(true);

    s.time.add(MINUTE);
    for (const id of s.theirs) await s.update(s.pat, id, { access: "workspace", rateCap: 60 });
    for (const id of s.theirs) await next(s, id);
    const nothing = async () => {
      for (const person of [s.sam, s.mia, s.owner]) expect(telling(await readBy(s.asked, person), s.marks), person.ownerId).toEqual([]);
      for (const job of s.jobs) expect(telling(await readByJob(s.asked, job), s.marks), `a Job of ${job.ownerId}`).toEqual([]);
    };
    await nothing();
    // What waited starts no Job, whoever's and whatever it is now, and that is told to nobody else either.
    s.time.add(MINUTE);
    await s.scheduler.tick();
    for (const id of s.theirs) expect(Object.values(await s.itemsOf(id)).sort(), id).toEqual(["refused", "started"]);
    const skipped = await s.db
      .select()
      .from(audit)
      .where(and(eq(audit.action, "job.skipped"), eq(audit.resourceId, s.hook.id)));
    expect(skipped).toMatchObject([{ ownerId: "pat", details: { reason: "refused", triggerName: "Private trigger", items: 1 } }]);
    expect((await s.jobsOf(s.hook.id)).concat(await s.jobsOf(s.polling.id))).toHaveLength(2);
    await nothing();
    for (const person of [s.sam, s.mia, s.owner])
      expect(JSON.stringify(await call(router.audit.list, { action: "job.skipped" }, { context: person }).catch(() => [])), person.ownerId).not.toContain(
        "job.skipped",
      );
    // It stays its owner's to see, while they may open the trigger.
    const [row] = await s.db.select().from(triggers).where(eq(triggers.id, s.hook.id));
    if (row!.access === "workspace") expect((await call(router.triggers.get, { id: s.hook.id }, { context: s.pat })).lastDeliveries).toHaveLength(2);
    expect(Object.keys(READERS).length).toBeGreaterThan(50);
  },
);

test("what comes after a trigger is opened, or taken over, is everyone's, and starts its Jobs", async () => {
  const s = await setup();
  s.time.add(MINUTE);
  await s.update(s.pat, s.hook.id, { access: "workspace", rateCap: 60 });
  const seen = async (context: typeof s.pat) => (await call(router.triggers.get, { id: s.hook.id }, { context })).lastDeliveries!.map((d) => d.itemId).sort();
  const said = (...ids: string[]) => ids.map((id) => `key:${id}`).sort();
  await receive(s, s.path, "open");
  expect(await seen(s.sam)).toEqual(said("open"));
  s.time.add(MINUTE);
  await s.scheduler.tick();
  expect(await s.itemsOf(s.hook.id)).toMatchObject({ "key:open": "started" });
  // The next owner starts anew.
  await s.update(s.sam, s.hook.id, { takeOver: true });
  expect([await seen(s.sam), await seen(s.pat)]).toEqual([[], said("open", `${WORD}-1`, `${WORD}-2`)]);
  await receive(s, s.path, "taken");
  await s.scheduler.tick();
  expect(await s.itemsOf(s.hook.id)).toMatchObject({ "key:taken": "started" });
  for (const context of [s.sam, s.mia]) expect(await seen(context)).toEqual(said("taken"));
});

test("a trigger that was never private keeps what waits and what it shows as someone takes it over", async () => {
  const s = await privateMail(["shared"]);
  const { id } = await s.make(s.pat, s.CONFIGS.webhook);
  expect(await s.row(id)).toMatchObject({ access: "workspace", openedAt: null });
  await s.deliver(id);
  await s.update(s.sam, id, { takeOver: true });
  expect((await call(router.triggers.get, { id }, { context: s.mia })).lastDeliveries).toHaveLength(1);
  await s.scheduler.tick();
  expect((await s.jobsOf(id)).map((r) => r.ownerId)).toEqual(["sam"]);
});

test("made private again, a trigger's own Jobs start only from what came since it was last opened", async () => {
  const s = await setup();
  s.time.add(MINUTE);
  await s.update(s.pat, s.hook.id, { access: "workspace", rateCap: 60 });
  await receive(s, s.path, "open");
  await s.update(s.pat, s.hook.id, { access: "private" });
  await s.scheduler.tick();
  expect(await s.itemsOf(s.hook.id)).toEqual({ [`key:${WORD}-1`]: "started", [`key:${WORD}-2`]: "refused", "key:open": "started" });
});

test("what waits from the private period is refused though a budget holds the trigger, and is counted by none", async () => {
  const s = await setup();
  await call(router.spending.setBudget, { scope: "trigger", triggerId: s.hook.id, budget: { period: "month", cents: 0 } }, { context: s.mia });
  s.time.add(MINUTE);
  await s.update(s.pat, s.hook.id, { access: "workspace", rateCap: 60 });
  const waits = async () => (await call(router.spending.waits, { subject: { scope: "workspace" } }, { context: s.mia })).items.map((i) => i.triggerId);
  expect(await waits()).toEqual([s.polling.id]);
  // Nor does its plugin's update, dropping it, ask about it.
  const [dropped] = await inUse(s.db, s.owner.workspaceId, s.pluginId, true, { leaving: new Set([`trigger:${s.hook.id}`]) });
  expect(dropped!.reasons.map((r) => r.key)).not.toContain("plugins.reason.held");
  await receive(s, s.path, "open");
  await s.scheduler.tick();
  expect(await s.itemsOf(s.hook.id)).toMatchObject({ [`key:${WORD}-2`]: "refused", "key:open": "deferred" });
});

test("a poll under way counts as the trigger is opened, whatever its server's clock said: what it finds starts no Job, and nobody else is told of it", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"));
  await s.scheduler.tick();
  s.mailbox.push({ id: WORD });
  s.time.add(6 * MINUTE);
  s.during.call = async () => {
    delete s.during.call;
    // Its opener's clock is behind.
    s.time.add(-2000);
    await s.update(s.pat, id, { access: "workspace" });
    s.time.add(3000);
  };
  await s.scheduler.tick();
  expect([await s.itemsOf(id), await s.jobsOf(id)]).toEqual([{ [WORD]: "refused" }, []]);
  expect((await call(router.triggers.get, { id }, { context: s.sam })).lastPolls).toEqual([]);
  expect((await call(router.triggers.get, { id }, { context: s.pat })).lastPolls).toHaveLength(2);
  // Mia reads the Audit, but nothing of that poll there.
  const of = async (context: typeof s.pat) => (await call(router.audit.list, { action: "poll.run" }, { context })).rows.length;
  expect(await of(s.mia)).toBe(0);
});

test("a tick that began before the trigger was opened leaves its poll to the next one, whose items start Jobs", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"));
  await s.scheduler.tick();
  s.mailbox.push({ id: "m1" });
  s.time.add(6 * MINUTE);
  const began = s.time.now();
  s.time.add(1000);
  await s.update(s.pat, id, { access: "workspace" });
  s.time.add(began.getTime() - s.time.now().getTime());
  await s.scheduler.tick();
  expect(await s.itemsOf(id)).toEqual({});
  s.time.add(MINUTE);
  await s.scheduler.tick();
  expect(await s.itemsOf(id)).toEqual({ m1: "started" });
});

test("a delivery that came before a trigger changed hands, stored after, is nobody's to see", async () => {
  const s = await setup();
  const came = s.time.now();
  s.time.add(MINUTE);
  await s.update(s.pat, s.hook.id, { access: "workspace" });
  await s.update(s.sam, s.hook.id, { takeOver: true });
  await receive(s, s.path, "late", came);
  const [late] = await s.db.select().from(pollItems).where(eq(pollItems.itemId, "key:late")).orderBy(asc(pollItems.id));
  expect(late).toMatchObject({ ownerId: null, status: "deferred" });
  for (const context of [s.sam, s.mia]) expect((await call(router.triggers.get, { id: s.hook.id }, { context })).lastDeliveries).toEqual([]);
  await s.scheduler.tick();
  expect(await s.itemsOf(s.hook.id)).toMatchObject({ "key:late": "refused" });
});
