import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import type { Tx } from "../db/client.ts";
import { forced, settled } from "../db/test-support.ts";
import { calledBy } from "../audit/record.ts";
import { givePermissions } from "../agents/test-support.ts";
import { agents, audit, pollItems, questions, runs, toolSignInAgents, toolSignIns, tools, triggers, workspaceMembers } from "../db/schema.ts";
import { say, storedSentence } from "../messages/index.ts";
import { takeApproval } from "../platform/approvals.ts";
import { checked, previewOf } from "../access/test-support.ts";
import { router } from "../rpc/router.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { signInFor } from "../tools/sign-in-for.ts";
import type { TriggerConfig } from "./model.ts";
import { calling, MINUTE, NOBODY, privateMail, type PrivateMail, raced, withDiary } from "./test-support-private.ts";

// A trigger's use of a private account is checked as it is used, against the sign-in it was opened for, whatever its agent held when that
// one ended; and what a trigger took while it was private starts no Job of the workspace.

test.each(["disconnected and connected anew", "replaced by another account"])(
  "an account %s while the agent lacked the tool isn't the one the trigger was opened for, once the agent has it back and its owner allows it in a chat",
  async (how) => {
    const s = await calling();
    const { id } = await s.make(s.pat, s.CONFIGS.schedule, { access: "workspace" });
    await s.allowAgent();
    expect(await s.says(id)).toBe("read");
    await s.give(s.owner, "shared");
    if (how.startsWith("disconnected")) await s.disconnect();
    await s.signIn("pat");
    await s.give(s.owner, "mail", "shared");
    await s.allowAgent();
    expect(await s.says(id)).toMatch(NOBODY);
    expect(await s.without(id)).toBe(true);
    await s.allow(id);
    expect(await s.without(id)).toBe(false);
    expect(await s.says(id)).toBe("read");
  },
);

test("an agent that has the tool through a skill package only: the opening ends with its sign-in too", async () => {
  const s = await calling();
  const words = { name: "mailing", description: "Mail", instructions: "Read it.", requiredToolIds: [s.toolIds.mail] };
  const { packageId } = await call(router.skills.create, words, { context: s.owner });
  await call(router.agents.update, { ...s.clerk, id: s.agent.id, toolIds: [], skillPackageIds: [packageId] }, { context: s.owner });
  const { id } = await s.make(s.pat, s.CONFIGS.schedule);
  await s.allowAgent();
  expect(await s.says(id)).toBe("read");
  await s.signIn("pat");
  await s.allowAgent();
  expect([await s.says(id), await s.without(id)]).toEqual([expect.stringMatching(NOBODY), true]);
  await s.allow(id);
  expect(await s.says(id)).toBe("read");
});

test("a trigger allowed before its owner connects uses no account until they allow it there: not the first they connect, nor a later one", async () => {
  const s = await calling();
  const { id } = await s.make(s.sam, s.CONFIGS.schedule);
  for (const connect of [() => s.signIn("sam"), () => s.disconnect(s.sam).then(() => s.signIn("sam")), () => s.signIn("sam")]) {
    // Allowed with none there, or with the last one, it isn't for the next.
    await s.allow(id, s.sam);
    await connect();
    await s.allowAgent("sam");
    expect([await s.says(id), await s.without(id, s.sam)]).toEqual([expect.stringMatching(NOBODY), true]);
    await s.allow(id, s.sam);
    expect([await s.says(id), await s.without(id, s.sam)]).toEqual(["read", false]);
  }
});

test("someone back in the workspace, connected anew: a trigger they opened before leaving doesn't use the account", async () => {
  const s = await calling();
  const before = await s.make(s.sam, s.CONFIGS.schedule);
  const after = await s.make(s.pat, s.CONFIGS.schedule);
  await s.signIn("sam");
  for (const userId of ["sam", "pat"]) {
    const place = { organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId };
    await call(router.workspace.removePerson, { ...place, userId }, { context: s.owner });
    await s.db.insert(workspaceMembers).values({ workspaceId: place.workspaceId, userId, role: "member" });
    await s.signIn(userId);
    await s.allowAgent(userId);
  }
  expect([await s.says(before.id), await s.says(after.id)]).toEqual([expect.stringMatching(NOBODY), expect.stringMatching(NOBODY)]);
});

test("a Job of a trigger its ended opening no longer covers isn't told how its owner's account stands", async () => {
  const s = await calling();
  const { id } = await s.make(s.pat, s.CONFIGS.schedule, { access: "workspace" });
  await s.says(id);
  const [job] = await s.jobsOf(id);
  const context = { ...s.pat, job: { runId: job!.id, ownerId: "pat", workspaceId: s.owner.workspaceId, agentId: s.agent.id } } as typeof s.pat;
  const mine = async () => (await call(router.tools.get, { id: s.toolIds.mail }, { context })).mine;
  expect(await mine()).toMatchObject({ status: "connected" });
  await s.signIn("pat");
  expect(await mine()).toBeUndefined();
});

/** Pat's poll of Mail past its baseline, private, one Job an hour: `m2` started a Job and `m3` waits. */
async function waiting() {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"));
  await s.update(s.pat, id, { rateCap: 1 });
  const tick = async (minutes = 6) => {
    s.time.add(minutes * MINUTE);
    await s.scheduler.tick();
  };
  await tick();
  s.mailbox.push({ id: "m2" }, { id: "m3" });
  await tick();
  expect(await s.itemsOf(id)).toEqual({ m2: "started", m3: "deferred" });
  return { ...s, id, tick };
}
/** Whether each Job of the trigger is the workspace's to read. */
const open = async (s: PrivateMail, id: string) => (await s.jobsOf(id)).map((r) => r.conversationId === null).sort();

test("opening a private poll in Who has access: its check names the account and what goes, and a save checked before more arrived is told it changed", async () => {
  const s = await waiting();
  const change = { kind: "trigger" as const, id: s.id, access: "workspace" as const, grants: [] };
  expect((await previewOf(s.pat, change)).notes).toMatchObject({
    accounts: [{ tool: s.toolIds.mail, name: expect.any(String) }],
    dropped: [],
    drops: { waiting: 1 },
    opensItems: true,
  });
  const save = await checked(s.pat, change);
  await s.db.insert(pollItems).values({ id: "late", triggerId: s.id, itemId: "m9", content: "", firstSeen: s.time.now(), status: "deferred" });
  expect(await call(router.access.set, save, { context: s.pat })).toEqual({ changed: true });
  expect(await s.itemsOf(s.id)).toMatchObject({ m3: "deferred", m9: "deferred" });
  expect(await call(router.access.set, await checked(s.pat, change), { context: s.pat })).toHaveProperty("version");
  expect((await s.db.select({ access: triggers.access }).from(triggers).where(eq(triggers.id, s.id)))[0]).toEqual({ access: "workspace" });
});

test("making a Workspace poll Private as its owner's sign-in stopped working: its check says what waits goes, and a save checked before more arrived is told it changed", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"));
  const opening = { kind: "trigger" as const, id, access: "workspace" as const, grants: [] };
  await call(router.access.set, await checked(s.pat, opening), { context: s.pat });
  const wait = (itemId: string) =>
    s.db.insert(pollItems).values({ id: itemId, triggerId: id, itemId, content: "", firstSeen: s.time.now(), status: "deferred" });
  await wait("w1");
  await s.db.update(toolSignIns).set({ oauthStatus: "reauthorize" }).where(eq(toolSignIns.toolId, s.toolIds.mail));
  // Private, it ends the use of that account: the poll starts from the present, and what waits goes.
  const change = { ...opening, access: "private" as const };
  expect((await previewOf(s.pat, change)).notes).toMatchObject({ dropped: [expect.any(String)], drops: { waiting: 1 }, resetsPoll: true });
  const save = await checked(s.pat, change);
  await wait("w2");
  expect(await call(router.access.set, save, { context: s.pat })).toEqual({ changed: true });
  expect(await s.itemsOf(id)).toMatchObject({ w1: "deferred", w2: "deferred" });
  expect(await call(router.access.set, await checked(s.pat, change), { context: s.pat })).toHaveProperty("version");
  expect(Object.values(await s.itemsOf(id))).not.toContain("deferred");
});

test("taking over a Workspace poll of the private account of someone who left, in Who has access: its check counts what waits, and a save checked before more arrived is told it changed", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"));
  const change = { kind: "trigger" as const, id, access: "workspace" as const, grants: [] };
  await call(router.access.set, await checked(s.pat, change), { context: s.pat });
  const wait = (itemId: string) =>
    s.db.insert(pollItems).values({ id: itemId, triggerId: id, itemId, content: "", firstSeen: s.time.now(), status: "deferred" });
  await wait("w1");
  await s.db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, s.owner.workspaceId), eq(workspaceMembers.userId, "pat")));
  // Pat leaves: the organization's owner manages it now. Taken over, it reads Pat's account no more: it starts from the present, and what waits goes, as the check says.
  const taking = { ...change, takeOver: true };
  const [notes] = (await call(router.access.preview, taking, { context: s.owner })).items;
  expect(notes!.notes).toMatchObject({ drops: { waiting: 1 }, takenDrops: true });
  const save = { ...taking, version: notes!.version };
  await wait("w2");
  expect(await call(router.access.set, save, { context: s.owner })).toEqual({ changed: true });
  expect(await s.itemsOf(id)).toMatchObject({ w1: "deferred", w2: "deferred" });
  const again = (await call(router.access.preview, taking, { context: s.owner })).items[0]!;
  expect(again.notes).toMatchObject({ drops: { waiting: 2 } });
  expect(await call(router.access.set, { ...taking, version: again.version }, { context: s.owner })).toHaveProperty("version");
  expect((await s.row(id)).ownerId).toBe(s.owner.ownerId);
  expect(Object.values(await s.itemsOf(id))).not.toContain("deferred");
});

test("a poll's item that waited behind the rate cap while the trigger was private starts no Job of the workspace", async () => {
  const s = await waiting();
  s.time.add(MINUTE);
  await s.update(s.pat, s.id, { access: "workspace" });
  await s.tick(61);
  expect(await s.itemsOf(s.id)).toEqual({ m2: "baseline", m3: "baseline" });
  s.mailbox.push({ id: "m4" });
  await s.tick(61);
  expect(await s.itemsOf(s.id)).toMatchObject({ m3: "baseline", m4: "started" });
  expect(await open(s, s.id)).toEqual([false, true]);
});

test("a poll's item recorded by a call under way as the trigger is opened is the workspace's, and what the poll found before starts none", async () => {
  const s = await waiting();
  await s.update(s.pat, s.id, { rateCap: 60 });
  s.mailbox.push({ id: "m4" });
  s.during.call = async () => {
    delete s.during.call;
    s.time.add(1000);
    await s.update(s.pat, s.id, { access: "workspace" });
  };
  // `m3` starts before the poll's call, while the trigger is still private.
  await s.tick();
  expect(await s.itemsOf(s.id)).toEqual({ m2: "baseline", m3: "baseline", m4: "started" });
  expect(await open(s, s.id)).toEqual([false, false, true]);
});

test.each([0, 1000])("a delivery received while the webhook was private, %s ms after its opener's clock, starts no Job of the workspace", async (ahead) => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.CONFIGS.webhook);
  expect(await s.deliver(id, new Date(s.time.now().getTime() + ahead))).toMatchObject({ result: "stored" });
  await s.update(s.pat, id, { access: "workspace" });
  s.time.add(MINUTE);
  await s.scheduler.tick();
  expect([Object.values(await s.itemsOf(id)), await open(s, id)]).toEqual([["baseline"], []]);
  // The rest is the workspace's to see, and what came before nobody's.
  await s.fire("webhook", id);
  expect(await open(s, id)).toEqual([true]);
  const seen = async (context: typeof s.pat) => (await call(router.triggers.get, { id }, { context })).lastDeliveries!.length;
  expect([await seen(s.pat), await seen(s.sam)]).toEqual([1, 1]);
});

test("items of a trigger still private start its Jobs", async () => {
  const s = await waiting();
  await s.tick(61);
  expect([await s.itemsOf(s.id), await open(s, s.id)]).toEqual([{ m2: "started", m3: "started" }, [false, false]]);
});

test.each(["the deletion", "the disconnection"])("an agent's deletion and its owner's disconnection at the same time both finish, %s first", async (first) => {
  const s = await calling();
  await s.make(s.pat, s.CONFIGS.schedule);
  const { id: spare } = await call(router.agents.create, { ...s.clerk, name: "Scout", toolIds: [s.toolIds.mail] }, { context: s.owner });
  await s.allowAgent();
  await call(router.tools.removeAllowedAgent, { id: s.toolIds.mail, agentId: s.agent.id }, { context: s.pat });
  const [pair] = await s.db.select().from(toolSignInAgents);
  await s.db.insert(toolSignInAgents).values({ ...pair!, agentId: spare });
  const both = [() => call(router.agents.delete, { id: s.agent.id }, { context: s.owner }), () => s.disconnect()];
  const [a, b] = first === "the deletion" ? both : both.toReversed();
  // Each holds what it takes first, and waits for the agent's pair with the account.
  const results = onPostgres
    ? await forced(s.db, (tx) => tx.select().from(toolSignInAgents).where(eq(toolSignInAgents.agentId, s.agent.id)).for("update"), a!, b!)
    : await Promise.all([settled(a!()), settled(b!())]);
  expect(results).toEqual([null, null]);
  expect(await s.db.select().from(agents).where(eq(agents.id, s.agent.id))).toEqual([]);
  // The other agent they removed stays removed on their next sign-in.
  const [mine] = await s.db.select().from(toolSignIns).where(eq(toolSignIns.userId, "pat"));
  expect(mine).toMatchObject({ oauthStatus: "authorize" });
  expect(await s.db.select().from(toolSignInAgents)).toEqual([{ signInId: mine!.id, agentId: spare, removed: true, declined: false }]);
});

test("a poll that is off can't be saved with a writing action, and one whose action writes since can still be turned off", async () => {
  const s = await privateMail();
  const action = (name: string, readOnly: boolean) => ({ name, description: "", inputSchema: { type: "object" }, ...(readOnly ? { readOnly } : {}) });
  const marks = (list: boolean) =>
    s.db
      .update(tools)
      .set({ actions: [action("list", list), action("send", false)] as never })
      .where(eq(tools.id, s.toolIds.mail));
  await marks(true);
  const { id } = await s.make(s.pat, s.poll("mail"), { access: "workspace" });
  const refused = { code: "BAD_REQUEST", data: { key: "tools.poll.onlyReads" } };
  const send = { ...s.poll("mail"), action: "send" } as TriggerConfig;
  // Turned off by the save that picks it, or off already.
  await expect(s.update(s.pat, id, { enabled: false, config: send })).rejects.toMatchObject(refused);
  await s.update(s.pat, id, { enabled: false });
  for (const context of [s.pat, s.sam]) await expect(s.update(context, id, { config: send })).rejects.toMatchObject(refused);
  expect(await s.row(id)).toMatchObject({ enabled: false, config: { action: "list" } });
  await s.update(s.pat, id, { enabled: true });
  await marks(false);
  await expect(s.update(s.pat, id, { name: "Evening" })).rejects.toMatchObject(refused);
  // As the page's form sends it, with the rest of what it shows.
  await s.update(s.pat, id, { enabled: false, config: s.poll("mail") });
  await expect(s.update(s.pat, id, { name: "Evening" })).rejects.toMatchObject(refused);
  expect(await s.row(id)).toMatchObject({ enabled: false, name: "Morning" });
});

test("allowing a trigger covers the accounts of the tools it uses then, not those of a tool its agent is given later", async () => {
  const s = await calling();
  const diary = await withDiary(s);
  const mine = async (toolId: string) => (await s.db.select().from(toolSignIns).where(eq(toolSignIns.toolId, toolId)))[0]!.id;
  const made = await s.make(s.pat, s.CONFIGS.schedule);
  const poll = await s.make(s.pat, s.poll("mail"));
  const mail = [s.toolIds.mail, await mine(s.toolIds.mail)];
  for (const { id } of [made, poll]) expect((await s.row(id)).privateOpenedFor).toEqual(mail);
  // As by Allow, once the one it was opened for ended.
  await s.signIn("pat");
  await s.allow(made.id);
  expect((await s.row(made.id)).privateOpenedFor).toEqual([s.toolIds.mail, await mine(s.toolIds.mail)]);
  await diary.give(s.toolIds.mail, diary.id);
  // Neither the first they made there, though they allow the agent on it, nor one after it.
  for (const signIn of ["the first", "another"]) {
    if (signIn === "another") await diary.connect();
    await s.allowAgent("pat", diary.id);
    expect([await s.without(made.id), await s.says(made.id, diary.id)], signIn).toEqual([true, expect.stringMatching(NOBODY)]);
  }
  // The tool it was opened for serves on.
  await s.allowAgent();
  expect(await s.says(made.id)).toBe("read");
  await s.allow(made.id);
  expect(await s.without(made.id)).toBe(false);
  expect((await s.row(made.id)).privateOpenedFor.toSorted()).toEqual([s.toolIds.mail, diary.id, await mine(s.toolIds.mail), await mine(diary.id)].sort());
  expect(await s.says(made.id, diary.id)).toBe("read");
});

test("a tool given to the agent after its trigger was opened isn't covered before its owner connects there either: the first they connect waits for them to allow it", async () => {
  const s = await calling();
  const diary = await withDiary(s);
  await s.db.delete(toolSignIns).where(eq(toolSignIns.toolId, diary.id));
  const { id } = await s.make(s.pat, s.CONFIGS.schedule, { access: "workspace" });
  await diary.give(s.toolIds.mail, diary.id);
  expect([await s.without(id), await s.says(id, diary.id)]).toEqual([
    true,
    "Diary needs pat's own sign-in: they open Tools › Diary and select Connect my account.",
  ]);
  await diary.connect();
  await s.allowAgent("pat", diary.id);
  expect([await s.without(id), await s.says(id, diary.id)]).toEqual([true, expect.stringMatching(NOBODY)]);
  await s.allow(id);
  expect([await s.without(id), await s.says(id, diary.id)]).toEqual([false, "read"]);
});

test("a Job of a trigger whose owner has no account that works says to connect one, allowed or not; the general refusal is for one that works, or work not theirs", async () => {
  const s = await calling();
  const OF = "Mail needs pat's own sign-in: they open Tools › Mail and select Connect my account.";
  const OWN = "Mail needs your own sign-in: open Tools › Mail and select Connect my account.";
  // Made private, its Jobs are Pat's conversations; open to the workspace, others read them.
  const made = async (access: "private" | "workspace", accounts?: string[]) => (await s.make(s.pat, s.CONFIGS.schedule, { access, accounts })).id;
  const ids = [await made("private"), await made("private", []), await made("workspace"), await made("workspace", [])];
  // Nobody opened it, as one an agent's first private tool made private (`closeTheirs`).
  const never = await made("workspace");
  await s.db.update(triggers).set({ privateOpenedBy: null, privateOpenedFor: [] }).where(eq(triggers.id, never));
  const said = async () => {
    const all: string[] = [];
    for (const id of [...ids, never]) all.push(await s.says(id));
    return all;
  };
  await s.allowAgent();
  const no = expect.stringMatching(NOBODY);
  expect(await said()).toEqual(["read", no, "read", no, no]);
  await s.db.update(toolSignIns).set({ oauthStatus: "reauthorize" });
  expect(await said()).toEqual(Array(5).fill(expect.stringMatching(/stopped working: re-authorize it/)));
  await s.disconnect();
  expect(await said()).toEqual([OWN, OWN, OF, OF, OF]);

  // The conversation shared: nothing of their account is said there.
  const [job] = await s.jobsOf(ids[1]!);
  const [mail] = await s.db.select().from(tools).where(eq(tools.id, s.toolIds.mail));
  const refusal = async () => {
    const chosen = await signInFor(s.db, mail!, { runId: job!.id, agentId: s.agent.id });
    // Never `missing`: they would have to allow it too.
    return "refused" in chosen ? [chosen.kind, storedSentence(chosen.refused)] : null;
  };
  expect(await refusal()).toEqual(["refused", OWN]);
  await s.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, job!.id));
  expect(await refusal()).toEqual(["refused", expect.stringMatching(/^This conversation is shared/)]);
  await s.db.update(triggers).set({ privateOpenedBy: null }).where(eq(triggers.id, ids[1]!));
  expect(await refusal()).toEqual(["refused", no]);
  // Someone else's trigger since: Pat's Jobs of it are nobody's.
  await s.update(s.sam, ids[3]!, { takeOver: true });
  const [pats] = await s.jobsOf(ids[3]!);
  const chosen = await signInFor(s.db, mail!, { runId: pats!.id, agentId: s.agent.id });
  expect("refused" in chosen && storedSentence(chosen.refused)).toMatch(NOBODY);
});

test("the agents that use an account by a poll leave out one whose trigger wasn't opened for it, though it is its owner's first there", async () => {
  const s = await calling();
  const { id } = await s.make(s.sam, s.poll("mail"), { access: "workspace" });
  const listed = async () => (await call(router.tools.allowedAgents, { id: s.toolIds.mail }, { context: s.sam })).map((a) => a.id);
  await s.signIn("sam");
  expect([await listed(), await s.without(id, s.sam)]).toEqual([[], true]);
  await s.allow(id, s.sam);
  expect([await listed(), await s.without(id, s.sam)]).toEqual([[s.agent.id], false]);
});

test("giving an agent its first private tool opens no trigger: no page named what each of who gave it would use", async () => {
  const s = await privateMail(["shared"]);
  const diary = await withDiary(s);
  const mine = async (toolId: string) => (await s.db.select().from(toolSignIns).where(eq(toolSignIns.toolId, toolId)))[0]!.id;
  const [made, polling] = [await s.make(s.pat, s.CONFIGS.schedule), await s.make(s.pat, s.CONFIGS.webhook)];
  // One that polls Mail, which its agent lost since.
  await s.db
    .update(triggers)
    .set({ kind: "poll", config: s.poll("mail"), enabled: false })
    .where(eq(triggers.id, polling.id));
  await call(router.agents.update, { ...s.clerk, id: s.agent.id, toolIds: [diary.id] }, { context: s.pat });
  for (const { id } of [made, polling]) expect(await s.row(id)).toMatchObject({ access: "private", privateOpenedBy: null, privateOpenedFor: [] });
  // Allowed on its page, each is for what that one uses.
  await s.allowAccount(s.pat, made.id);
  await s.allowAccount(s.pat, polling.id);
  expect((await s.row(made.id)).privateOpenedFor).toEqual([diary.id, await mine(diary.id)]);
  expect((await s.row(polling.id)).privateOpenedFor.toSorted()).toEqual([diary.id, s.toolIds.mail, await mine(diary.id), await mine(s.toolIds.mail)].sort());
});

const leave = async (s: PrivateMail, userId: string) => {
  const place = { organizationId: s.owner.organizationId, workspaceId: s.owner.workspaceId };
  await call(router.workspace.removePerson, { ...place, userId }, { context: s.owner });
  await s.db.insert(workspaceMembers).values({ workspaceId: place.workspaceId, userId, role: "member" });
};

test("someone who leaves ends what they opened there, though they never connected: back, the first account they connect isn't used until they allow it", async () => {
  const s = await calling();
  const { id } = await s.make(s.sam, s.CONFIGS.schedule);
  const pats = await s.make(s.pat, s.CONFIGS.schedule);
  await leave(s, "sam");
  expect(await s.row(id)).toMatchObject({ ownerId: "sam", privateOpenedBy: null, privateOpenedFor: [] });
  expect(await s.row(pats.id)).toMatchObject({ privateOpenedBy: "pat" });
  await s.signIn("sam");
  await s.allowAgent("sam");
  expect([await s.says(id), await s.without(id, s.sam)]).toEqual([expect.stringMatching(NOBODY), true]);
  await s.allow(id, s.sam);
  expect(await s.says(id)).toBe("read");
});

test("someone who leaves takes the agents they removed with them: back and connected anew, their poll reads once they allow it", async () => {
  const s = await waiting();
  await call(router.tools.removeAllowedAgent, { id: s.toolIds.mail, agentId: s.agent.id }, { context: s.pat });
  await leave(s, "pat");
  expect(await s.db.select().from(toolSignInAgents)).toEqual([]);
  await s.signIn("pat");
  await s.allowAccount(s.pat, s.id);
  await s.tick();
  expect(await s.lastPoll(s.id)).toMatchObject({ status: "baseline" });
});

test("an agent that only polls is removed though its person disconnected just before, and stays so on their next account", async () => {
  const s = await waiting();
  await call(router.tools.disconnectMine, { id: s.toolIds.mail }, { context: s.pat });
  await call(router.tools.removeAllowedAgent, { id: s.toolIds.mail, agentId: s.agent.id }, { context: s.pat });
  expect(await s.db.select().from(toolSignInAgents)).toMatchObject([{ agentId: s.agent.id, removed: true }]);
  // Said once.
  await call(router.tools.removeAllowedAgent, { id: s.toolIds.mail, agentId: s.agent.id }, { context: s.pat });
  const rows = await s.db.select().from(audit).where(eq(audit.resourceId, s.toolIds.mail));
  expect(rows.filter((r) => r.details.operation === "agent-removed")).toHaveLength(1);
  await s.signIn("pat");
  await s.allowAccount(s.pat, s.id);
  await s.tick();
  expect(await s.lastPoll(s.id)).toMatchObject({ status: "skipped" });
});

test("the agents that use an account by a poll are those whose trigger was opened for that account", async () => {
  const s = await waiting();
  const listed = async () => (await call(router.tools.allowedAgents, { id: s.toolIds.mail }, { context: s.pat })).map((a) => a.id);
  expect(await listed()).toEqual([s.agent.id]);
  await s.signIn("pat");
  expect(await listed()).toEqual([]);
  await s.allowAccount(s.pat, s.id);
  expect(await listed()).toEqual([s.agent.id]);
});

test("an item found with an account that was replaced starts no Job with the next, even if the clock says both came at once", async () => {
  const s = await waiting();
  await s.db.update(pollItems).set({ status: "deferred", firstSeen: s.time.now() }).where(eq(pollItems.itemId, "m3"));
  await s.signIn("pat");
  expect((await s.jobsOf(s.id)).length).toBe(1);
  s.time.add(61 * MINUTE);
  // The poll itself isn't due: only what waits is decided.
  await s.db
    .update(triggers)
    .set({ nextFireAt: new Date(s.time.now().getTime() + MINUTE) })
    .where(eq(triggers.id, s.id));
  await s.scheduler.tick();
  expect([await s.itemsOf(s.id), (await s.jobsOf(s.id)).length]).toEqual([{ m2: "started", m3: "refused" }, 1]);
});

test("what waits is refused as its owner's page allows a poll its account no more, though the account is the same, and starts no Job once allowed again", async () => {
  const s = await waiting();
  expect(await s.itemsOf(s.id)).toEqual({ m2: "started", m3: "deferred" });
  await s.allowAccount(s.pat, s.id, []);
  expect(await s.itemsOf(s.id)).toEqual({ m2: "started", m3: "refused" });
  await s.allowAccount(s.pat, s.id);
  await s.update(s.pat, s.id, { rateCap: 60 });
  await s.tick();
  expect((await s.jobsOf(s.id)).length).toBe(1);
});

test("allowing a trigger another of its accounts leaves its poll of one it still uses as it was: what waits starts, and nothing is skipped", async () => {
  const s = await waiting();
  const diary = await withDiary(s);
  await diary.connect();
  await diary.give(s.toolIds.mail, diary.id);
  const before = await s.row(s.id);
  expect(before.lastCheckedAt).not.toBeNull();
  expect((await call(router.triggers.get, { id: s.id }, { context: s.pat })).withoutAccount).toEqual([diary.id]);
  s.mailbox.push({ id: "m4" });
  await s.allowAccount(s.pat, s.id);
  expect((await call(router.triggers.get, { id: s.id }, { context: s.pat })).withoutAccount).toBeUndefined();
  expect((await s.row(s.id)).lastCheckedAt).toEqual(before.lastCheckedAt);
  await s.update(s.pat, s.id, { rateCap: 60 });
  await s.tick();
  expect(await s.itemsOf(s.id)).toEqual({ m2: "started", m3: "started", m4: "started" });
});

test.each([false, true])(
  "what its person answered no to ends with the account (the agent removed too: %s): on the next one they are asked again",
  async (removed) => {
    const s = await calling();
    const { id } = await s.make(s.pat, s.CONFIGS.schedule);
    const [mine] = await s.db.select().from(toolSignIns).where(eq(toolSignIns.userId, "pat"));
    await s.db.insert(toolSignInAgents).values({ signInId: mine!.id, agentId: s.agent.id, declined: true, removed });
    const asked = () => s.db.select().from(questions).where(eq(questions.addresseeId, "pat"));
    await s.says(id);
    expect(await asked()).toEqual([]);
    const next = await s.signIn("pat");
    expect(await s.db.select().from(toolSignInAgents)).toEqual(removed ? [{ signInId: next, agentId: s.agent.id, removed: true, declined: false }] : []);
    await s.allow(id);
    await s.says(id);
    expect(await asked()).toMatchObject([{ status: "pending", apart: true }]);
  },
);

/** Pat and Sam on Mail, each with a pair for each of three agents, removed or allowed; in an order of their own in the table. */
async function pairs() {
  const s = await calling();
  await s.signIn("sam");
  const spare = async (name: string) => (await call(router.agents.create, { ...s.clerk, name, toolIds: [s.toolIds.mail] }, { context: s.owner })).id;
  const agentIds = [s.agent.id, await spare("Scout"), await spare("Page")].sort();
  const signIns = (await s.db.select().from(toolSignIns)).map((r) => r.id).sort();
  for (const [i, agentId] of agentIds.toReversed().entries())
    for (const signInId of signIns.toReversed()) await s.db.insert(toolSignInAgents).values({ signInId, agentId, removed: i !== 1 });
  const deleting = (...ids: string[]) =>
    s.db
      .transaction((tx) => s.owner.engine.deleteAgents(tx, calledBy({ actorId: s.owner.ownerId, access: { workspaceId: s.owner.workspaceId } }), ids))
      .then(() => undefined);
  return { ...s, agentIds, signIns, deleting };
}
type Pairs = Awaited<ReturnType<typeof pairs>>;
const ENDING: Record<string, (s: Pairs) => Promise<unknown>> = {
  "a disconnection": (s) => s.disconnect(),
  "a change of address": (s) => call(router.tools.update, { id: s.toolIds.mail, url: "https://elsewhere.example.com/mcp" }, { context: s.owner }),
  "another account": (s) => s.signIn("pat"),
  "leaving the workspace": (s) => leave(s, "pat"),
};
const EACH_PAIR = [0, 1].flatMap((signIn) => [0, 1, 2].map((agent) => [signIn, agent] as const));

test.each(Object.entries(ENDING))(
  "%s while one or several agents are deleted finishes, and so do they, whichever began first and wherever they meet",
  { timeout: 600_000 },
  async (_, end) => {
    for (const count of [1, 3])
      for (const first of ["the deletion", "the end"])
        for (const [signIn, agent] of onPostgres ? EACH_PAIR.slice(0, 6) : [[0, 0] as const]) {
          const s = await pairs();
          const gone = count === 1 ? [s.agentIds[agent]!] : s.agentIds;
          const both = [() => s.deleting(...gone), () => end(s)];
          const [a, b] = first === "the deletion" ? both : both.toReversed();
          const pair = and(eq(toolSignInAgents.signInId, s.signIns[signIn]!), eq(toolSignInAgents.agentId, s.agentIds[agent]!));
          const results = await raced(s.db, (tx) => tx.select().from(toolSignInAgents).where(pair).for("update"), a!, b!);
          expect(results, `${count} deleted, ${first} first, at ${signIn}/${agent}`).toEqual([null, null]);
          expect((await s.db.select().from(agents)).filter((x) => gone.includes(x.id))).toEqual([]);
        }
  },
);

test.each(["leaving", "the removal"])("someone who removes an agent as they lose the workspace: both finish, %s first", async (first) => {
  const s = await waiting();
  const remove = () => call(router.tools.removeAllowedAgent, { id: s.toolIds.mail, agentId: s.agent.id }, { context: s.pat });
  const both = [() => leave(s, "pat"), remove];
  const [a, b] = first === "leaving" ? both : both.toReversed();
  expect(await raced(s.db, (tx) => tx.select().from(triggers).where(eq(triggers.id, s.id)).for("update"), a!, b!)).toEqual([null, null]);
  expect(await s.row(s.id)).toMatchObject({ privateOpenedBy: null });
});

/** `pairs`, each of whose agents also asked Pat and Sam apart about their account; and Mail runs unasked on every agent. By sign-in then agent, `asked` gives the question's id. */
async function askedApart() {
  const s = await pairs();
  await s.db.delete(toolSignInAgents);
  const { id } = await s.make(s.pat, s.CONFIGS.schedule);
  await s.says(id);
  await s.db.delete(questions);
  const [job] = await s.jobsOf(id);
  const people = new Map((await s.db.select().from(toolSignIns)).map((r) => [r.id, r.userId]));
  const asked: Record<string, string> = {};
  // Ids in one order, rows in the other.
  const all = s.signIns.flatMap((signIn) => s.agentIds.map((agentId) => ({ signIn, agentId })));
  for (const [i, { signIn, agentId }] of all.entries()) asked[`${signIn} ${agentId}`] = `q_${i}`;
  for (const { signIn, agentId } of all.toReversed()) {
    const subject = { kind: "tool" as const, agentId, toolId: s.toolIds.mail, action: "list", target: "", signIn };
    await s.db.insert(questions).values({
      ...{ id: asked[`${signIn} ${agentId}`]!, ownerId: people.get(signIn), addresseeId: people.get(signIn), runId: job!.id },
      ...{ placement: "notifications", kind: "approval", apart: true, status: "pending" },
      payload: { kind: "permission", toolName: "Mail: list", input: {}, canAlwaysAllow: false },
      remember: { scopes: [], subject },
    });
  }
  for (const agentId of s.agentIds) await givePermissions(s.db, agentId, s.toolIds.mail, { unasked: ["list"], denied: [], chosen: true });
  const pats = s.signIns.find((signIn) => people.get(signIn) === "pat")!;
  return { ...s, asked, pats };
}

test.each(Object.entries(ENDING))(
  "%s while agents that asked about the account are deleted finishes, and so do they, whichever began first",
  { timeout: 600_000 },
  async (_, end) => {
    for (const first of ["the deletion", "the end"])
      for (const at of onPostgres ? [0, 1, 2, 3, 4, 5] : [0]) {
        const s = await askedApart();
        const both = [() => s.deleting(...s.agentIds), () => end(s)];
        const [a, b] = first === "the deletion" ? both : both.toReversed();
        const hold = (tx: Tx) =>
          tx
            .select()
            .from(questions)
            .where(eq(questions.id, `q_${at}`))
            .for("update");
        expect(await raced(s.db, hold, a!, b!), `${first} first, at question ${at}`).toEqual([null, null]);
        expect(await s.db.select().from(questions).where(eq(questions.status, "pending"))).toEqual([]);
      }
  },
);

test.each(Object.entries(ENDING).flatMap(([name, end]) => (["the answer", "the end"] as const).map((first) => [name, first, end] as const)))(
  "%s as its person answers what was asked about the account finishes, and so does the answer, %s first",
  async (_, first, end) => {
    const s = await askedApart();
    const questionId = s.asked[`${s.pats} ${s.agent.id}`]!;
    const answer = () => call(router.questions.answer, { questionId, answer: { kind: "permission", decision: "allow" } }, { context: s.pat });
    const both = [answer, () => end(s)];
    const [a, b] = first === "the answer" ? both : both.toReversed();
    const hold = (tx: Tx) => tx.select().from(questions).where(eq(questions.id, questionId)).for("update");
    // PGlite's one connection holds nothing apart: one after the other there.
    const [one, two] = onPostgres ? await raced(s.db, hold, a!, b!) : [await settled(a!()), await settled(b!())];
    const [answered, ended] = first === "the answer" ? [one, two] : [two, one];
    expect(ended).toBeNull();
    // Too late, it is refused.
    if (first === "the answer") expect(answered).toBeNull();
    else expect(answered).toMatchObject({ code: expect.stringMatching(/^(NOT_FOUND|CONFLICT|BAD_REQUEST|FORBIDDEN)$/) });
    const [q] = await s.db.select().from(questions).where(eq(questions.id, questionId));
    expect(q!.status).toBe(first === "the answer" ? "answered" : "expired");
    // Whatever was answered ends with the account.
    expect(await s.db.select().from(toolSignInAgents)).toEqual([]);
  },
);

test.each(["the call", "the removal", "the answer"] as const)(
  "an approval of a chat used as its person removes the agent from the account, or answers what was asked apart about the two, finishes, and so do they: %s first",
  async (first) => {
    for (const other of first === "the call" ? (["the removal", "the answer"] as const) : [first]) {
      const s = await askedApart();
      const chat = await s.make(s.pat, { kind: "manual", placement: "chat" });
      const { runId } = await call(router.jobs.start, { triggerId: chat.id }, { context: s.pat });
      const subject = { kind: "tool" as const, agentId: s.agent.id, toolId: s.toolIds.mail, action: "list", target: "", signIn: s.pats };
      await s.db.insert(questions).values({
        ...{ id: "q_chat", ownerId: "pat", addresseeId: "pat", runId, placement: "notifications", kind: "approval", status: "answered" },
        payload: { kind: "permission", toolName: "mail_list", input: {}, canAlwaysAllow: false },
        about: { tool: "Mail", toolId: s.toolIds.mail, action: "list", description: "", note: say("questions.ownAccountLater", { name: "Mail" }) },
        remember: { scopes: [], subject, mark: "mark" },
        ...{ answer: { kind: "permission", decision: "allow" }, answeredBy: { type: "user", userId: "pat" }, answeredAt: s.time.now() },
      });
      const [tool] = await s.db.select().from(tools).where(eq(tools.id, s.toolIds.mail));
      const signIn = await signInFor(s.db, tool!, { runId, agentId: s.agent.id });
      if ("refused" in signIn) throw new Error(signIn.refused);
      expect(signIn.asks).toBe(true);
      const job = { runId, ownerId: "pat", workspaceId: s.owner.workspaceId, agentId: s.agent.id };
      let taken: boolean | undefined;
      const use = async () => (taken = (await takeApproval(s.db, job, "mail_list", {}, { mark: "mark", signIn })) !== null);
      const questionId = s.asked[`${s.pats} ${s.agent.id}`]!;
      const others = {
        "the removal": () => call(router.tools.removeAllowedAgent, { id: s.toolIds.mail, agentId: s.agent.id }, { context: s.pat }),
        "the answer": () => call(router.questions.answer, { questionId, answer: { kind: "permission", decision: "allow" } }, { context: s.pat }),
      };
      const both = [use, others[other]];
      const [a, b] = first === "the call" ? both : both.toReversed();
      const hold = (tx: Tx) => tx.select().from(questions).where(eq(questions.id, questionId)).for("update");
      const results = onPostgres ? await raced(s.db, hold, a!, b!) : [await settled(a!()), await settled(b!())];
      const [used, ended] = first === "the call" ? results : results.toReversed();
      expect(used, other).toBeNull();
      const pair = and(eq(toolSignInAgents.signInId, s.pats), eq(toolSignInAgents.agentId, s.agent.id));
      const pairs = await s.db.select().from(toolSignInAgents).where(pair);
      if (other === "the removal") {
        // Wholly before or wholly after: the agent isn't allowed once it is removed.
        expect([ended, taken, pairs]).toEqual([null, first === "the call", first === "the call" ? [expect.objectContaining({ removed: true })] : []]);
      } else {
        // Used first, it answers what was asked apart: that one is over.
        expect(ended).toEqual(first === "the call" ? expect.objectContaining({ code: expect.stringMatching(/^(NOT_FOUND|CONFLICT)$/) }) : null);
        expect([taken, pairs]).toEqual([true, [expect.objectContaining({ removed: false, declined: false })]]);
      }
    }
  },
);
