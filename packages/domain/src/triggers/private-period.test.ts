import { call } from "@orpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import type { Tx } from "../db/client.ts";
import { audit, pollItems, polls, triggers, workspaceMembers } from "../db/schema.ts";
import { forced, settled, waitingSessions } from "../db/test-support.ts";
import type { JobIdentity } from "../platform/call.ts";
import { inUse } from "../plugins/closure.ts";
import { router } from "../rpc/router.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { type Ids, readBy, readByJob, READERS, telling } from "../rpc/test-support.ts";
import type { TriggerConfig } from "./model.ts";
import { kit, MINUTE, privateMail, type PrivateMail } from "./test-support-private.ts";
import { receiveDelivery } from "./webhooks.ts";

// Opening a private trigger leaves nothing of its private period on it (`leavePrivatePeriod`, `procedures.ts`): no reader finds any, and
// nothing that waited starts a Job. `READERS` is every procedure that could tell of it, and `readByJob` every tool: a new one fails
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
  "what a trigger took in while private is left for no procedure or tool to tell, and starts no Job, %s",
  { timeout: 180_000 },
  async (_, next) => {
    const s = await setup();
    // Each is there to be found: its owner finds it by every procedure that tells of it.
    const his = await readBy(s.asked, s.pat);
    const tells = (mark: string) => new Set(telling(his, [mark]).map((name) => name.split(" ")[0]));
    for (const path of ["triggers.get", "triggers.list", "runs.get", "system.status"]) expect(tells(WORD), path).toContain(path);
    for (const path of ["triggers.get", "triggers.list", "audit.list"]) expect(tells(String(FOUND)), path).toContain(path);
    expect(s.times.some((at) => tells(at).has("spending.waits"))).toBe(true);

    s.time.add(MINUTE);
    for (const id of s.theirs) await s.update(s.pat, id, { access: "workspace", rateCap: 60 });
    for (const id of s.theirs) await next(s, id);
    const nothing = async () => {
      // The Audit keeps its rows, which hold ids, kinds and counts: never a word of what came.
      const found = (read: Map<string, string>) => [...telling(read, s.marks).filter((name) => !/^audit/.test(name)), ...telling(read, [WORD])];
      for (const person of [s.sam, s.mia, s.owner]) expect(found(await readBy(s.asked, person)), person.ownerId).toEqual([]);
      for (const job of s.jobs) expect(found(await readByJob(s.asked, job)), `a Job of ${job.ownerId}`).toEqual([]);
    };
    await nothing();
    // Its owner of then has the Jobs that ran, private to them, and nothing else.
    const left = telling(await readBy(s.asked, s.pat), [WORD]).map((name) => name.split(" ")[0]);
    expect(left).toContain("runs.get");
    for (const path of ["triggers.get", "triggers.list", "system.status", "spending.waits"]) expect(left).not.toContain(path);
    // The rows keep what dedup reads, and no more.
    expect(await s.db.select().from(polls).where(inArray(polls.triggerId, s.theirs))).toEqual([]);
    for (const item of await s.db.select().from(pollItems).where(inArray(pollItems.triggerId, s.theirs)))
      expect(item).toMatchObject({ status: "baseline", content: "", message: null, heldBy: null, contentRemovedAt: expect.any(Date) });
    // Its plugin's update, dropping it, asks about nothing that waits.
    const reasons = (await inUse(s.db, s.owner.workspaceId, s.pluginId, true, { leaving: new Set(s.theirs.map((id) => `trigger:${id}`)) })).flatMap(
      (u) => u.reasons,
    );
    expect(reasons.map((r) => r.key)).not.toContain("plugins.reason.held");
    s.time.add(MINUTE);
    await s.scheduler.tick();
    expect((await s.jobsOf(s.hook.id)).concat(await s.jobsOf(s.polling.id))).toHaveLength(2);
    expect(Object.keys(READERS).length).toBeGreaterThan(50);
  },
);

test("what a trigger already took while private is not taken for new once it is opened; what comes after is everyone's, whoever owns it next", async () => {
  const s = await setup();
  s.time.add(MINUTE);
  for (const id of s.theirs) await s.update(s.pat, id, { access: "workspace", rateCap: 60 });
  const seen = async (context: typeof s.pat) => (await call(router.triggers.get, { id: s.hook.id }, { context })).lastDeliveries!.map((d) => d.itemId).sort();
  const jobs = async () => [(await s.jobsOf(s.hook.id)).length, (await s.jobsOf(s.polling.id)).length];
  // Sent again, and found again: one that started a Job, and one that waited.
  for (const n of [1, 2]) expect(await receive(s, s.path, `${WORD}-${n}`)).toMatchObject({ result: "duplicate" });
  s.time.add(6 * MINUTE);
  await s.scheduler.tick();
  expect([await jobs(), await seen(s.pat)]).toEqual([[1, 1], []]);
  await receive(s, s.path, "open");
  s.mailbox.push({ id: "open" });
  s.time.add(6 * MINUTE);
  await s.scheduler.tick();
  expect(await jobs()).toEqual([2, 2]);
  await receive(s, s.path, "waits");
  await s.update(s.sam, s.hook.id, { takeOver: true });
  for (const context of [s.pat, s.sam, s.mia]) expect(await seen(context)).toEqual(["key:open", "key:waits"]);
  await s.scheduler.tick();
  expect((await s.jobsOf(s.hook.id)).map((r) => r.ownerId).sort()).toEqual(["pat", "pat", "sam"]);
});

test("a private trigger deleted: the Audit's rows of its polls and deliveries stay its owner's", async () => {
  const s = await setup();
  for (const id of s.theirs) {
    await s.db.update(triggers).set({ pluginId: null }).where(eq(triggers.id, id));
    await call(router.triggers.delete, { id }, { context: s.pat });
  }
  const rows = async (context: typeof s.pat, action: "poll.run" | "webhook.received") => (await call(router.audit.list, { action }, { context })).rows.length;
  for (const action of ["poll.run", "webhook.received"] as const) expect([await rows(s.mia, action), (await rows(s.pat, action)) > 0]).toEqual([0, true]);
});

test("its owner is told what opening it drops, and who takes over a poll of a private account what that drops: as many as go, and nothing when none does", async () => {
  const s = await setup();
  const drops = async (id: string, context = s.pat) => (await call(router.triggers.get, { id }, { context })).drops;
  expect([await drops(s.polling.id), await drops(s.hook.id)]).toEqual([
    { waiting: 1, polls: true },
    { waiting: 1, polls: false },
  ]);
  // Never to a Job, whose conversation others may read.
  const job = { ...s.pat, job: { ...s.jobs[0]!, runId: s.privateJobs[0]! } } as typeof s.pat;
  expect(await drops(s.polling.id, job)).toBeUndefined();
  s.time.add(MINUTE);
  for (const id of s.theirs) await s.update(s.pat, id, { access: "workspace" });
  for (const context of [s.pat, s.sam]) for (const id of s.theirs) expect(await drops(id, context)).toBeUndefined();
  // Items wait again, at the cap: a take-over drops those of the private account's poll, and lets a webhook's go on.
  await receive(s, s.path, "open");
  s.mailbox.push({ id: "open-1" }, { id: "open-2" });
  s.time.add(6 * MINUTE);
  await s.scheduler.tick();
  const waiting = Object.values(await s.itemsOf(s.polling.id)).filter((status) => status === "deferred").length;
  expect(waiting).toBeGreaterThan(0);
  expect([await drops(s.polling.id, s.sam), await drops(s.polling.id), await drops(s.hook.id, s.sam)]).toEqual([
    { waiting, polls: false },
    undefined,
    undefined,
  ]);
  await s.update(s.sam, s.polling.id, { takeOver: true });
  expect(Object.values(await s.itemsOf(s.polling.id))).not.toContain("deferred");
});

/** A promise, and what settles it. */
function gated() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

type Hold = (tx: Tx, triggerId: string) => Promise<unknown>;
/**
 * Holds what records item `itemId` at its insert, the trigger's row left alone: an insert of the same item, never kept, for which it waits.
 * With no foreign key checked, as that would hold the trigger.
 */
const atInsert =
  (itemId: string): Hold =>
  async (tx, triggerId) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.insert(pollItems).values({ id: "held", triggerId, itemId, content: "", firstSeen: new Date(), status: "baseline" });
    await tx.delete(pollItems).where(eq(pollItems.id, "held"));
  };
/** Holds what records a poll that found nothing at its row. */
const atPoll: Hold = (tx, triggerId) =>
  tx
    .select()
    .from(polls)
    .where(and(eq(polls.triggerId, triggerId), eq(polls.status, "calling")))
    .for("update");

/** What comes in as the trigger is opened: each is let finish by `end`, and `hold` holds it inside the transaction that records it. */
const INTAKES = {
  "a delivery": async (s: PrivateMail) => {
    const { id } = await s.make(s.pat, s.CONFIGS.webhook);
    const { path } = await call(router.triggers.replaceUrl, { id }, { context: s.pat });
    await receive(s, path, "before");
    return { id, end: () => receive(s, path, WORD), hold: atInsert(`key:${WORD}`) };
  },
  "a poll's result": (s: PrivateMail) => underWay(s, () => {}, atInsert(WORD)),
  "a poll whose call was refused": (s: PrivateMail) => underWay(s, () => (s.during.answer = () => ({ ok: false, error: "refused" })), atPoll),
  "a poll whose call broke": (s: PrivateMail) =>
    underWay(
      s,
      () => {
        throw new Error("broke");
      },
      atPoll,
    ),
};
async function underWay(s: PrivateMail, ends: () => void, hold: Hold) {
  const { id } = await s.make(s.pat, s.poll("mail"));
  await s.scheduler.tick();
  await s.update(s.pat, id, { rateCap: 1 });
  s.mailbox.push({ id: "started" }, { id: "before" });
  s.time.add(6 * MINUTE);
  await s.scheduler.tick();
  s.mailbox.push({ id: WORD });
  s.time.add(6 * MINUTE);
  const gate = gated();
  const called = gated();
  s.during.call = async () => {
    delete s.during.call;
    called.resolve();
    await gate.promise;
    ends();
  };
  const ticking = s.scheduler.tick();
  await called.promise;
  return {
    id,
    end: () => {
      gate.resolve();
      return ticking;
    },
    hold,
  };
}

test.each(Object.keys(INTAKES).flatMap((intake) => (["the opening", "the intake"] as const).map((first) => [intake, first] as const)))(
  "%s as the trigger is opened, %s first: dropped with the rest, or the workspace's",
  async (intake, first) => {
    const s = await privateMail();
    // the key is one of the test's own cases, from INTAKES itself (a Semgrep false positive)
    // nosemgrep
    const { id, end, hold: held } = await INTAKES[intake as keyof typeof INTAKES](s);
    const opening = () => s.update(s.pat, id, { access: "workspace", rateCap: 60 });
    const [a, b] = first === "the opening" ? [opening, end] : [end, opening];
    // Each held once it has its trigger's lock, for which the other waits: the opening before its deletion, the intake at what it writes.
    const hold = (tx: Tx) =>
      first === "the opening"
        ? tx
            .select()
            .from(pollItems)
            .where(and(eq(pollItems.triggerId, id), eq(pollItems.status, "deferred")))
            .for("update")
        : held(tx, id);
    expect(onPostgres ? await forced(s.db, hold, a, b) : [await settled(a()), await settled(b())]).toEqual([null, null]);
    const { lastPolls, lastDeliveries = [] } = await call(router.triggers.get, { id }, { context: s.sam });
    const after = first === "the opening";
    expect(lastPolls.length + lastDeliveries.length).toBe(after ? 1 : 0);
    await s.scheduler.tick();
    const items = await s.itemsOf(id);
    const [mine] = Object.keys(items).filter((key) => key.endsWith(WORD));
    if (!/refused|broke/.test(intake)) expect(items[mine!]).toBe(after ? "started" : "baseline");
    expect(Object.entries(items).filter(([key]) => key !== mine)).toEqual(Object.keys(items).flatMap((key) => (key === mine ? [] : [[key, "baseline"]])));
    expect((await s.jobsOf(id)).filter((r) => r.conversationId === null)).toHaveLength(after && mine ? 1 : 0);
  },
);

test.each(["goes on", "is refused", "breaks"])(
  "a poll opened between two of its pages keeps its place in the trigger's history, which counts and names what came after alone: its walk %s",
  async (walk) => {
    const s = await privateMail();
    const { id } = await s.make(s.pat, { ...s.poll("mail"), continuation: { path: "next", argument: "page" } } as TriggerConfig);
    await s.scheduler.tick();
    const pages = [["before-1", "before-2"], ["after-1"], ["after-2", "after-3"]];
    s.during.answer = ({ page = "0" }) => {
      const n = Number(page);
      if (n === 2 && walk === "breaks") throw new Error("broke");
      if (n === 2 && walk === "is refused") return { ok: false, error: "refused" };
      return { ok: true, data: { items: pages[n]!.map((item) => ({ id: item })), ...(pages[n + 1] ? { next: `${n + 1}` } : {}) }, hasMore: false };
    };
    // As its second page is asked for.
    let asked = 0;
    s.during.call = async () => {
      if (++asked === 2) await s.update(s.pat, id, { access: "workspace" });
    };
    s.time.add(6 * MINUTE);
    const at = s.time.now();
    await s.scheduler.tick();
    const status = walk === "goes on" ? "polled" : "failed";
    const found = walk === "goes on" ? 3 : 1;
    const { lastPolls } = await call(router.triggers.get, { id }, { context: s.sam });
    expect(lastPolls).toMatchObject([{ at, status, found, fresh: found }]);
    expect(lastPolls[0]!.items.map((i) => i.itemId).sort()).toEqual(["after-1", "after-2", "after-3"].slice(0, found));
    expect((await s.jobsOf(id)).filter((r) => r.conversationId === null)).toHaveLength(found);
  },
);

test("a poll opened while its last page is asked for, then broken, keeps its place too", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, { ...s.poll("mail"), continuation: { path: "next", argument: "page" } } as TriggerConfig);
  s.during.answer = ({ page }) => {
    if (page) throw new Error("broke");
    return { ok: true, data: { items: [{ id: WORD }], next: "1" }, hasMore: false };
  };
  s.during.call = async () => {
    if (s.calls.length === 2) await s.update(s.pat, id, { access: "workspace" });
  };
  await s.scheduler.tick();
  const { lastPolls } = await call(router.triggers.get, { id }, { context: s.sam });
  expect(lastPolls).toMatchObject([{ status: "failed", found: 0, fresh: 0, items: [] }]);
});

test("a tick as the trigger is being opened leaves its poll to the next one, whose items start the workspace's Jobs", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"));
  await s.scheduler.tick();
  await s.update(s.pat, id, { rateCap: 1 });
  s.mailbox.push({ id: "started" }, { id: "before" });
  s.time.add(6 * MINUTE);
  await s.scheduler.tick();
  s.mailbox.push({ id: "m1" });
  s.time.add(6 * MINUTE);
  const calls = s.calls.length;
  const open = () => s.update(s.pat, id, { access: "workspace", rateCap: 60 });
  if (onPostgres) {
    const items = (tx: Tx) => tx.select().from(pollItems).where(eq(pollItems.triggerId, id)).for("update");
    // The tick waits for nothing: it ends while the opening is held.
    const held = gated();
    const release = gated();
    const holder = s.db.transaction(async (tx) => {
      await items(tx);
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const opening = open();
    await vi.waitFor(async () => expect(await waitingSessions(s.db)).toBe(1));
    await s.scheduler.tick().finally(release.resolve);
    await Promise.all([holder, opening]);
    expect(s.calls).toHaveLength(calls);
  } else await open();
  await s.scheduler.tick();
  expect(await s.itemsOf(id)).toEqual({ started: "baseline", before: "baseline", m1: "started" });
});
