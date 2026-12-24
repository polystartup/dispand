import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { toolSignIns, triggers } from "../db/schema.ts";
import { stored, storedSentence } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { MINUTE, privateMail } from "./test-support-private.ts";

// Polls of a private account: they read with their trigger's owner's while the use they opened holds, and start from the present
// when whose account that is, or its sign-in, changes.

const NOBODY = "Mail uses each person's own account, only in their own conversations, and this work isn't one.";

/** Pat's poll of Mail past its baseline, one Job an hour: `m1` was there, `m2` started a Job and `m3` waits. */
async function polling(access?: "workspace") {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"), access ? { access } : {});
  await s.update(s.pat, id, { rateCap: 1 });
  const tick = async (minutes = 6) => {
    s.time.add(minutes * MINUTE);
    await s.scheduler.tick();
  };
  s.mailbox.push({ id: "m1" });
  await tick();
  s.mailbox.push({ id: "m2" }, { id: "m3" });
  await tick();
  expect(await s.itemsOf(id)).toEqual({ m1: "baseline", m2: "started", m3: "deferred" });
  return { ...s, id, tick };
}
const said = (message: string | null | undefined) => message && storedSentence(message);

test("a private trigger's poll records with its owner's private account, though its agent hasn't asked for it yet", async () => {
  const s = await polling();
  expect(await s.lastPoll(s.id)).toMatchObject({ status: "polled", found: 3, fresh: 2 });
  expect(new Set(s.calls.map((c) => c.toolId))).toEqual(new Set([s.toolIds.mail]));
  expect((await s.jobsOf(s.id)).map((r) => [r.ownerId, r.conversationId === r.id])).toEqual([["pat", true]]);
});

test("a poll whose private use ended calls nothing, saying why, and starts from the present once its owner opens it again", async () => {
  const s = await polling("workspace");
  await s.update(s.sam, s.id, { takeOver: true });
  expect(await s.itemsOf(s.id)).toMatchObject({ m3: "refused" });
  const before = s.calls.length;
  s.mailbox.push({ id: "m4" });
  await s.tick();
  expect(s.calls).toHaveLength(before);
  const last = await s.lastPoll(s.id);
  expect([last!.status, said(last!.message)]).toEqual(["skipped", NOBODY]);
  // Sam opens it for Sam's own: what is there then starts nothing.
  await s.signIn("sam");
  await s.update(s.sam, s.id, { access: "private" });
  await s.tick(61);
  expect(await s.itemsOf(s.id)).toMatchObject({ m4: "baseline" });
  s.mailbox.push({ id: "m5" });
  await s.tick();
  expect(await s.itemsOf(s.id)).toMatchObject({ m4: "baseline", m5: "started" });
  expect((await s.jobsOf(s.id)).map((r) => r.ownerId).sort()).toEqual(["pat", "sam"]);
});

test("a new sign-in of its owner's starts a private account's poll from the present; tokens only refreshed, and anyone's save, don't", async () => {
  const s = await polling("workspace");
  await s.db.update(toolSignIns).set({ oauthSealed: "refreshed", updatedAt: s.time.now() });
  await s.update(s.mia, s.id, { instructions: "By Mia." });
  await s.tick();
  expect(await s.itemsOf(s.id)).toEqual({ m1: "baseline", m2: "started", m3: "deferred" });
  // The item that waited was the last account's: it starts nothing, though the next poll is far.
  await s.signIn("pat");
  s.mailbox.push({ id: "m4" });
  const [due] = await s.db.select({ at: triggers.nextFireAt }).from(triggers).where(eq(triggers.id, s.id));
  await s.db
    .update(triggers)
    .set({ nextFireAt: new Date(s.time.now().getTime() + 1000 * MINUTE) })
    .where(eq(triggers.id, s.id));
  await s.tick(61);
  expect(await s.itemsOf(s.id)).toEqual({ m1: "baseline", m2: "started", m3: "refused" });
  await s.db.update(triggers).set({ nextFireAt: due!.at }).where(eq(triggers.id, s.id));
  await s.tick();
  expect(await s.itemsOf(s.id)).toMatchObject({ m4: "baseline" });
  s.mailbox.push({ id: "m5" });
  await s.tick();
  expect(await s.itemsOf(s.id)).toMatchObject({ m5: "started" });
});

test.each([
  ["disconnects", stored("tools.fail.ownMissingOf", { name: "Mail", person: "pat" })],
  ["connects anew", stored("engine.poll.signIn")],
])("a poll whose owner %s while its call is under way records nothing, and drops its waiting items", async (how, message) => {
  const s = await polling();
  s.mailbox.push({ id: "m4" });
  s.during.call = async () => {
    if (how === "connects anew") return s.signIn("pat");
    await call(router.tools.disconnectMine, { id: s.toolIds.mail }, { context: s.pat });
  };
  await s.tick();
  expect(await s.itemsOf(s.id)).toEqual({ m1: "baseline", m2: "started", m3: "refused" });
  expect(await s.lastPoll(s.id)).toMatchObject({ status: "skipped", found: 0, message });
});
