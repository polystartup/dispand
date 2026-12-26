import { call } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
import { expect, test } from "vitest";
import { givePermissions } from "../agents/test-support.ts";
import { tools, toolSignIns, triggers, workspaceMembers } from "../db/schema.ts";
import { stored, storedSentence } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { signInFor } from "../tools/sign-in-for.ts";
import type { TriggerConfig } from "./model.ts";
import { MINUTE, privateMail, type PrivateMail } from "./test-support-private.ts";

// Polls of a private account: they only read, with their trigger's owner's while the use they opened holds, which ends with the sign-in it
// was opened for; opened again, they start from the present.

const NOBODY = "Mail uses each person's own account, only in their own conversations and the triggers they allowed it on, and this work isn't one of them.";
const MISSING = (person: string) => `Mail needs ${person}'s own sign-in: they open Tools › Mail and select Connect my account.`;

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
/** The person whose private account on Mail the trigger uses now, or the sentence it is refused with. */
async function accountOf(s: PrivateMail, triggerId: string): Promise<string> {
  const [mail] = await s.db.select().from(tools).where(eq(tools.id, s.toolIds.mail));
  const chosen = await signInFor(s.db, mail!, { triggerId });
  return "refused" in chosen ? storedSentence(chosen.refused) : chosen.mine!.userId;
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
  expect([last!.status, said(last!.message)]).toEqual(["skipped", MISSING("sam")]);
  await s.signIn("sam");
  await s.tick();
  expect(said((await s.lastPoll(s.id))!.message)).toBe(NOBODY);
  expect(s.calls).toHaveLength(before);
  // Sam opens it for Sam's own: what is there then starts nothing.
  await s.update(s.sam, s.id, { access: "private" });
  await s.tick(61);
  expect(await s.itemsOf(s.id)).toMatchObject({ m4: "baseline" });
  s.mailbox.push({ id: "m5" });
  await s.tick();
  expect(await s.itemsOf(s.id)).toMatchObject({ m4: "baseline", m5: "started" });
  expect((await s.jobsOf(s.id)).map((r) => r.ownerId).sort()).toEqual(["pat", "sam"]);
});

const allow = (s: Awaited<ReturnType<typeof polling>>) => s.allowAccount(s.pat, s.id);

test("a new sign-in of its owner's ends a private account's poll until they open it again, from the present; tokens only refreshed, and anyone's save, don't", async () => {
  const s = await polling("workspace");
  await s.db.update(toolSignIns).set({ oauthSealed: "refreshed", updatedAt: s.time.now() });
  await s.update(s.mia, s.id, { instructions: "By Mia." });
  await s.tick();
  expect(await s.itemsOf(s.id)).toEqual({ m1: "baseline", m2: "started", m3: "deferred" });
  // The item that waited was the last account's: it starts nothing.
  await s.signIn("pat");
  expect(await s.row(s.id)).toMatchObject({ access: "workspace", enabled: true });
  expect(await accountOf(s, s.id)).toBe(NOBODY);
  s.mailbox.push({ id: "m4" });
  const before = s.calls.length;
  await s.tick(61);
  expect(s.calls).toHaveLength(before);
  expect(said((await s.lastPoll(s.id))!.message)).toBe(NOBODY);
  expect(await s.itemsOf(s.id)).toEqual({ m1: "baseline", m2: "started", m3: "refused" });
  // Nobody else opens it, a colleague's save included.
  await s.update(s.mia, s.id, { enabled: false });
  await s.update(s.mia, s.id, { enabled: true });
  expect(await accountOf(s, s.id)).toBe(NOBODY);
  await allow(s);
  await s.tick();
  expect(await s.itemsOf(s.id)).toMatchObject({ m4: "baseline" });
  s.mailbox.push({ id: "m5" });
  await s.tick();
  expect(await s.itemsOf(s.id)).toMatchObject({ m5: "started" });
});

test.each(["disconnects", "connects anew"])("a poll whose owner %s while its call is under way records nothing, and drops its waiting items", async (how) => {
  const s = await polling();
  s.mailbox.push({ id: "m4" });
  s.during.call = async () => {
    if (how === "connects anew") return s.signIn("pat");
    await call(router.tools.disconnectMine, { id: s.toolIds.mail }, { context: s.pat });
  };
  await s.tick();
  expect(await s.itemsOf(s.id)).toEqual({ m1: "baseline", m2: "started", m3: "refused" });
  const last = await s.lastPoll(s.id);
  expect(last).toMatchObject({ status: "skipped", found: 0 });
  expect(said(last!.message)).toBe(how === "disconnects" ? MISSING("pat") : NOBODY);
});

const place = (s: PrivateMail) => ({ organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId });
/** What ends Pat's sign-in on Mail, or puts another account in its place. */
const ENDS: Record<string, (s: PrivateMail) => Promise<unknown>> = {
  "disconnected by them": (s) => call(router.tools.disconnectMine, { id: s.toolIds.mail }, { context: s.pat }),
  "shared by them": (s) => call(router.tools.shareMine, { id: s.toolIds.mail, name: "Team mail" }, { context: s.pat }),
  "ended by another address": (s) => call(router.tools.update, { id: s.toolIds.mail, url: "https://elsewhere.example.com/mcp" }, { context: s.owner }),
  // Its client is saved, whatever becomes of the sign-in it starts.
  "ended by another client": (s) => call(router.tools.authorize, { id: s.toolIds.mail, client: { clientId: "other" } }, { context: s.owner }).catch(() => {}),
  "ended as they leave the workspace": (s) => call(router.workspace.removePerson, { ...place(s), userId: "pat" }, { context: s.owner }),
  "replaced by a new one": (s) => s.signIn("pat"),
};

test.each(Object.entries(ENDS))(
  "a private account %s takes the use its person opened on their triggers of that tool with it, and no one else's",
  async (_, end) => {
    const s = await privateMail();
    await s.signIn("sam");
    const pats = [await s.make(s.pat, s.poll("mail"), { access: "workspace" }), await s.make(s.pat, s.CONFIGS.schedule), await s.make(s.pat, s.CONFIGS.button)];
    const sams = await s.make(s.sam, s.CONFIGS.schedule);
    await end(s);
    const all = /address|client/.test(_);
    // Each connected again, and Pat back in the workspace: the triggers opened before use neither one's new account.
    if (/leave/.test(_)) await s.db.insert(workspaceMembers).values({ workspaceId: s.owner.workspaceId, userId: "pat", role: "member" });
    await s.signIn("pat");
    if (all) await s.signIn("sam");
    for (const t of pats) {
      expect(await s.row(t.id)).toMatchObject({ access: t.access, ownerId: "pat", enabled: true });
      expect(await accountOf(s, t.id)).toBe(NOBODY);
    }
    expect(await s.row(sams.id)).toMatchObject({ access: "private" });
    expect(await accountOf(s, sams.id)).toBe(all ? NOBODY : "sam");
  },
);

test("a private account's end leaves the triggers of other tools as they are", async () => {
  const s = await privateMail(["shared"]);
  const { id } = await s.make(s.pat, s.CONFIGS.schedule);
  await s.db.update(triggers).set({ privateOpenedBy: "pat" }).where(eq(triggers.id, id));
  await ENDS["disconnected by them"]!(s);
  expect(await s.row(id)).toMatchObject({ privateOpenedBy: "pat" });
});

test("an agent its person removed stays removed across a disconnection and a new sign-in, its polls allowed again or not", async () => {
  const s = await polling();
  const allowed = async () => (await call(router.tools.allowedAgents, { id: s.toolIds.mail }, { context: s.pat })).map((a) => a.id);
  // It only polls, and is listed for that.
  expect(await allowed()).toEqual([s.agent.id]);
  for (const context of [s.sam, s.mia, s.owner]) expect(await call(router.tools.allowedAgents, { id: s.toolIds.mail }, { context })).toEqual([]);
  await call(router.tools.removeAllowedAgent, { id: s.toolIds.mail, agentId: s.agent.id }, { context: s.pat });
  expect(await allowed()).toEqual([]);
  const stopped = async () => {
    const before = s.calls.length;
    s.mailbox.push({ id: `n${s.mailbox.length}` });
    await s.tick();
    expect(s.calls).toHaveLength(before);
    expect(said((await s.lastPoll(s.id))!.message)).toMatch(/^This trigger doesn't read Mail now/);
  };
  await stopped();
  await call(router.tools.disconnectMine, { id: s.toolIds.mail }, { context: s.pat });
  await s.signIn("pat");
  await allow(s);
  await stopped();
  // As by a new sign-in in place of the one they have.
  await s.signIn("pat");
  await allow(s);
  await stopped();
  expect(await allowed()).toEqual([]);
});

test("a poll of a private account only reads: an action not marked read-only is refused as anyone saves it, and called at no tick", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"), { access: "workspace" });
  const readOnly = true as const;
  const action = (name: string, more = {}) => ({ name, description: "", inputSchema: { type: "object" }, ...more });
  await s.db
    .update(tools)
    .set({ actions: [action("list", { readOnly }), action("search", { readOnly }), action("send")] })
    .where(inArray(tools.id, Object.values(s.toolIds)));
  for (const toolId of Object.values(s.toolIds)) {
    await givePermissions(s.db, s.agent.id, toolId, { unasked: ["list", "search", "send"], denied: [], chosen: true });
    await call(router.tools.setPollable, { id: toolId, action: "send", allowed: true }, { context: s.sam });
  }
  const config = (name: string, of: "mail" | "shared" = "mail") => ({ ...s.poll(of), action: name }) as TriggerConfig;
  const refused = { code: "BAD_REQUEST", data: { key: "tools.poll.onlyReads" } };
  for (const context of [s.sam, s.mia, s.pat]) await expect(s.update(context, id, { config: config("send") })).rejects.toMatchObject(refused);
  await expect(s.make(s.pat, config("send"))).rejects.toMatchObject(refused);
  expect((await s.row(id)).config).toMatchObject({ action: "list" });
  // Another action that only reads stays a colleague's to choose, and a shared account's polls the workspace's.
  await s.update(s.sam, id, { config: config("search") });
  await s.make(s.pat, config("send", "shared"));
  // Set before its mark was dropped: no tick calls it.
  await s.db
    .update(triggers)
    .set({ config: config("send") })
    .where(eq(triggers.id, id));
  await s.scheduler.tick();
  expect(s.calls.map((c) => c.toolId)).toEqual([s.toolIds.shared]);
  expect(await s.lastPoll(id)).toMatchObject({ status: "skipped", message: stored("tools.poll.onlyReads") });
});

test("a poll or a webhook opened to the workspace shows nobody what it took before, and what it takes since to everyone, whoever owns it next", async () => {
  const s = await polling();
  const ids = async (context: typeof s.owner) =>
    (await call(router.triggers.get, { id: s.id }, { context })).lastPolls.flatMap((p) => p.items.map((i) => i.itemId)).sort();
  s.time.add(MINUTE);
  await s.update(s.pat, s.id, { access: "workspace", rateCap: 60 });
  s.mailbox.push({ id: "m4" });
  await s.tick();
  for (const context of [s.pat, s.sam, s.mia]) expect(await ids(context)).toEqual(["m4"]);
  await s.update(s.sam, s.id, { takeOver: true });
  for (const context of [s.pat, s.sam, s.mia]) expect(await ids(context)).toEqual(["m4"]);
  // Never private: everyone's from the start.
  const open = await s.make(s.pat, s.poll("shared"), { access: "workspace" });
  await s.tick();
  expect((await call(router.triggers.get, { id: open.id }, { context: s.sam })).lastPolls[0]!.items).toHaveLength(4);

  const hook = await s.make(s.pat, s.CONFIGS.webhook);
  await s.fire("webhook", hook.id);
  await s.update(s.pat, hook.id, { access: "workspace" });
  const deliveries = async (context: typeof s.owner) => (await call(router.triggers.get, { id: hook.id }, { context })).lastDeliveries!.length;
  expect([await deliveries(s.pat), await deliveries(s.sam)]).toEqual([0, 0]);
  await s.fire("webhook", hook.id);
  expect([await deliveries(s.pat), await deliveries(s.sam)]).toEqual([1, 1]);
});
