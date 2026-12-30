import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { eventFires, toolSignIns } from "../db/schema.ts";
import { proposalView } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import { MINUTE, privateMail, type PrivateMail, proposed } from "./test-support-private.ts";

// An agent's proposal that opens a private trigger, or takes a poll of a private account over: its card says what goes, as the
// trigger's form does, and no kind of thing it didn't name goes as it is applied, however many of those it named do.

type Person = PrivateMail["pat"];
type Named = { item: number; kinds: ("waiting" | "polls" | "changes")[] };

/** Pat's private poll, with polls and one item that waits. */
async function setup() {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"));
  await s.update(s.pat, id, { rateCap: 1 });
  await s.scheduler.tick();
  s.mailbox.push({ id: "m1" }, { id: "m2" });
  s.time.add(6 * MINUTE);
  await s.scheduler.tick();
  /** One more item waits. */
  const more = async () => {
    s.mailbox.push({ id: `m${s.mailbox.length + 1}` });
    s.time.add(6 * MINUTE);
    await s.scheduler.tick();
  };
  /** `by`'s Stem proposes `inputs`, each a change of a trigger, and asks them. */
  const propose = async (by: Person, ...inputs: object[]) => {
    const { read, answer, ...asked } = await proposed(
      s,
      by,
      inputs.map((input) => ({ tool: "triggers_update", input })),
    );
    /** What the card says goes, by item. */
    const card = async () => (await read()).items.map((i) => i.privateDrops);
    return { ...asked, card, answer: (decision: "allow" | "deny", ...dropKinds: Named[]) => answer(decision, dropKinds.length ? { dropKinds } : {}) };
  };
  const waiting = async () => Object.values(await s.itemsOf(id)).filter((status) => status === "deferred").length;
  return { ...s, id, more, propose, waiting };
}

test("a proposal that opens a private trigger says to its owner what goes, never to a Job, and no longer once it is answered", async () => {
  const s = await setup();
  const p = await s.propose(s.pat, { id: s.id, access: "workspace" }, { id: s.id, name: "Mail" });
  expect(await p.card()).toEqual([{ waiting: 1, polls: true }, undefined]);
  // What goes is a loss, on the closed card too.
  const view = (await proposalView(s.db, "pat", p.proposalId))!;
  expect(view.consequences).toEqual(
    expect.arrayContaining([
      { item: 0, kind: "loss" },
      { item: 0, kind: "information" },
    ]),
  );
  const jobs = (await proposalView(s.db, p.job, p.proposalId))!;
  expect(jobs.items.some((item) => "drops" in item) || jobs.consequences.some((c) => c.kind === "loss")).toBe(false);
  await p.answer("deny");
  expect(await p.card()).toEqual([undefined, undefined]);
  expect(await s.waiting()).toBe(1);
});

test("a private trigger's table changes that wait are told to its owner, on its form and on a proposal's card, as no loss; opened, they start Jobs of the workspace", async () => {
  const s = await setup();
  const { id } = await s.make(s.pat, s.CONFIGS.table);
  await s.update(s.pat, id, { rateCap: 1 });
  const change = () => call(router.rows.create, { tableId: s.table.id, values: {} }, { context: s.owner });
  const told = async (context = s.pat) => (await call(router.triggers.get, { id }, { context })).drops;
  await change();
  await s.scheduler.tick();
  expect(await told()).toBeUndefined();
  await change();
  await change();
  await s.scheduler.tick();
  const drops = { waiting: 0, polls: false, changes: 2 };
  expect(await told()).toEqual(drops);
  const p = await s.propose(s.pat, { id, access: "workspace" }, { id, name: "Rows" });
  expect(await p.card()).toEqual([drops, undefined]);
  expect((await proposalView(s.db, "pat", p.proposalId))!.consequences.filter((c) => c.kind === "loss")).toEqual([]);
  expect((await proposalView(s.db, p.job, p.proposalId))!.items.some((item) => "drops" in item)).toBe(false);
  // Table changes that wait refuse nothing, named or not: none goes.
  await change();
  await s.scheduler.tick();
  await p.answer("allow");
  expect(await p.apply()).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }, { outcome: "made" }] } });
  expect([(await s.row(id)).access, await told()]).toEqual(["workspace", undefined]);
  await s.update(s.pat, id, { rateCap: 60 });
  s.time.add(MINUTE);
  await s.scheduler.tick();
  expect((await s.db.select().from(eventFires).where(eq(eventFires.triggerId, id))).map((f) => f.status)).toEqual(Array(4).fill("started"));
  expect((await s.jobsOf(id)).filter((r) => r.conversationId === null)).toHaveLength(3);
});

test("a private Take next list's waiting rows are told to its owner as what starts Jobs of the workspace once it is opened", async () => {
  const s = await setup();
  const { id } = await s.make(s.pat, { ...s.CONFIGS.table, operations: ["created", "updated"], take: {} });
  // Its harness's runner is elsewhere, offline: no row is taken, the three wait.
  for (let i = 0; i < 3; i++) await call(router.rows.create, { tableId: s.table.id, values: {} }, { context: s.owner });
  await s.scheduler.tick();
  expect((await call(router.triggers.get, { id }, { context: s.pat })).drops).toEqual({ waiting: 0, polls: false, changes: 3 });
});

test("approved with two items waiting, it goes with the five that wait by then, and drops them all", async () => {
  const s = await setup();
  await s.more();
  const p = await s.propose(s.pat, { id: s.id, access: "workspace" });
  expect(await p.card()).toEqual([{ waiting: 2, polls: true }]);
  // One more before the approval, two more before the change.
  await s.more();
  await p.answer("allow", { item: 0, kinds: ["waiting", "polls"] });
  expect(await p.status()).toBe("approved");
  await s.more();
  await s.more();
  expect(await s.waiting()).toBe(5);
  expect(await p.apply()).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }] } });
  expect([(await s.row(s.id)).access, await s.waiting(), await s.lastPoll(s.id)]).toEqual(["workspace", 0, undefined]);
});

test.each<[string, ...Named[]]>([
  ["what waits", { item: 0, kinds: ["polls"] }],
  ["its poll history", { item: 0, kinds: ["waiting", "changes"] }],
  ["anything, as a page from before it sent none"],
])("a change that would drop a kind its card didn't name is refused, and drops nothing: %s", async (_, ...named) => {
  const s = await setup();
  const p = await s.propose(s.pat, { id: s.id, access: "workspace" });
  await p.answer("allow", ...named);
  expect(await p.apply()).toMatchObject({
    ok: true,
    output: { items: [{ outcome: "refused", error: expect.stringMatching(/didn't name.*looks at it again/) }] },
  });
  expect([(await s.row(s.id)).access, await s.waiting(), !!(await s.lastPoll(s.id))]).toEqual(["private", 1, true]);
});

test("a proposal making a poll Private as its owner's sign-in stopped working says what waits goes; approved without it, it is refused", async () => {
  const s = await setup();
  await s.update(s.pat, s.id, { access: "workspace" });
  await s.more();
  await s.more();
  const waiting = await s.waiting();
  expect(waiting).toBeGreaterThan(0);
  await s.db.update(toolSignIns).set({ oauthStatus: "reauthorize" }).where(eq(toolSignIns.toolId, s.toolIds.mail));
  const unnamed = await s.propose(s.pat, { id: s.id, access: "private" });
  expect(await unnamed.card()).toEqual([{ waiting, polls: false }]);
  await unnamed.answer("allow");
  expect(await unnamed.apply()).toMatchObject({ ok: true, output: { items: [{ outcome: "refused" }] } });
  expect([(await s.row(s.id)).access, await s.waiting()]).toEqual(["workspace", waiting]);
  const named = await s.propose(s.pat, { id: s.id, access: "private" });
  await named.answer("allow", { item: 0, kinds: ["waiting"] });
  await named.apply();
  expect([(await s.row(s.id)).access, await s.waiting()]).toEqual(["private", 0]);
});

test("a proposal's own count of what waits never stands for the approver's: a sign-in that stops working after approval drops nothing", async () => {
  const s = await setup();
  await s.update(s.pat, s.id, { access: "workspace" });
  await s.more();
  const waiting = await s.waiting();
  const p = await s.propose(s.pat, { id: s.id, access: "private", expected: 999 });
  expect(await p.card()).toEqual([undefined]);
  await p.answer("allow");
  await s.db.update(toolSignIns).set({ oauthStatus: "reauthorize" }).where(eq(toolSignIns.toolId, s.toolIds.mail));
  expect(await p.apply()).toMatchObject({ ok: true, output: { items: [{ outcome: "refused" }] } });
  expect([(await s.row(s.id)).access, await s.waiting()]).toEqual(["workspace", waiting]);
});

test("a proposal that keeps a poll's access as it is still says what waits goes once that ends the use of its account", async () => {
  const s = await setup();
  await s.update(s.pat, s.id, { access: "workspace" });
  await s.more();
  const waiting = await s.waiting();
  await s.db.update(toolSignIns).set({ oauthStatus: "reauthorize" }).where(eq(toolSignIns.toolId, s.toolIds.mail));
  const p = await s.propose(s.pat, { id: s.id, name: "Mail", access: "workspace" });
  expect(await p.card()).toEqual([{ waiting, polls: false }]);
});

test("a proposal that takes over a poll of a private account says what waits goes, to who approves it", async () => {
  const s = await setup();
  await s.update(s.pat, s.id, { access: "workspace" });
  await s.more();
  await s.more();
  const waiting = await s.waiting();
  expect(waiting).toBeGreaterThan(0);
  const p = await s.propose(s.sam, { id: s.id, takeOver: true, workspaceKey: true }, { id: s.id, name: "Mail" });
  expect(await p.card()).toEqual([{ waiting, polls: false }, undefined]);
  await p.answer("allow", { item: 0, kinds: ["waiting"] });
  await p.apply();
  expect([(await s.row(s.id)).ownerId, await s.waiting()]).toEqual(["sam", 0]);
  // Its owner's own takes nothing over.
  const own = await s.propose(s.sam, { id: s.id, takeOver: true, workspaceKey: true });
  expect(await own.card()).toEqual([undefined]);
});

test("a poll whose owner left becomes its approver's by any change of it, and says what waits goes", async () => {
  const s = await setup();
  await s.update(s.pat, s.id, { access: "workspace" });
  await s.more();
  await s.more();
  const { organizationId, workspaceId } = s.owner;
  await call(router.workspace.removePerson, { organizationId, workspaceId, userId: "pat" }, { context: s.owner });
  const waiting = await s.waiting();
  expect(waiting).toBeGreaterThan(0);
  const p = await s.propose(s.sam, { id: s.id, name: "Mail" });
  expect(await p.card()).toEqual([{ waiting, polls: false }]);
  await p.answer("allow", { item: 0, kinds: ["waiting"] });
  await p.apply();
  expect([(await s.row(s.id)).ownerId, await s.waiting()]).toEqual(["sam", 0]);
});

test("a take-over whose card named nothing that waits is refused once items do: its owner, and they, stay as they were", async () => {
  const s = await setup();
  // Opened, it has nothing that waits.
  await s.update(s.pat, s.id, { access: "workspace" });
  expect(await s.waiting()).toBe(0);
  const p = await s.propose(s.sam, { id: s.id, takeOver: true, workspaceKey: true });
  expect(await p.card()).toEqual([undefined]);
  await p.answer("allow");
  await s.more();
  await s.more();
  const items = await s.itemsOf(s.id);
  expect(await s.waiting()).toBeGreaterThan(0);
  expect(await p.apply()).toMatchObject({ ok: true, output: { items: [{ outcome: "refused", error: expect.stringMatching(/didn't name/) }] } });
  expect([(await s.row(s.id)).ownerId, await s.itemsOf(s.id)]).toEqual(["pat", items]);
});
