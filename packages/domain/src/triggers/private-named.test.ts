import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import type { Tx } from "../db/client.ts";
import { agents, harnesses, proposals, runs, tools, triggers } from "../db/schema.ts";
import { storedSentence } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { InstalledTools } from "../tools/executor.ts";
import { calling, MINUTE, NOBODY, proposed, raced, withDiary } from "./test-support-private.ts";

// A trigger opened to the workspace is for the private accounts its owner's page named, or a proposal's card, and no other: whatever its
// agent has as the opening is saved, had before, or is given since.

/** Pat's private schedule on Clerk, which has Mail; Diary, that no agent has; Pat allowed Clerk on both. */
async function setup() {
  const s = await calling();
  const diary = await withDiary(s);
  await s.allowAgent();
  await s.allowAgent("pat", diary.id);
  const { id } = await s.make(s.pat, s.CONFIGS.schedule);
  const { mail } = s.toolIds;
  /** What a Job of the workspace's gets of Mail, and of Diary; and the tools the page says it runs without. */
  const uses = async (triggerId = id) => {
    expect((await s.row(triggerId)).access).toBe("workspace");
    const { withoutAccount } = await call(router.triggers.get, { id: triggerId }, { context: s.pat });
    return [await s.says(triggerId), await s.says(triggerId, diary.id), withoutAccount];
  };
  return { ...s, id, mail, diary, uses };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const MAIL_ALONE = (s: Setup) => ["read", expect.stringMatching(NOBODY), [s.diary.id]];

const holdTrigger = (s: Setup) => (tx: Tx) => tx.select().from(triggers).where(eq(triggers.id, s.id)).for("update");
const holdAgent = (s: Setup) => (tx: Tx) => tx.select().from(agents).where(eq(agents.id, s.agent.id)).for("update");
const CREATED = { name: "Evening", instructions: "Work.", config: { kind: "webhook" as const }, access: "workspace" as const };

/** Each opening, on a page read while Clerk had Mail alone: what saves it, giving the trigger's id, and the row it waits on once begun. */
const OPENINGS: Record<string, (s: Setup) => Promise<{ save: () => Promise<string>; hold: (tx: Tx) => Promise<unknown> }>> = {
  "allows the trigger": async (s) => {
    await s.db.update(triggers).set({ access: "workspace", privateOpenedBy: null, privateOpenedFor: [] }).where(eq(triggers.id, s.id));
    return { save: async () => (await s.allowAccount(s.pat, s.id, [s.mail])).id, hold: holdTrigger(s) };
  },
  "opens the trigger": async (s) => ({
    save: async () => (await s.update(s.pat, s.id, { access: "workspace", accounts: [s.mail] })).id,
    hold: holdTrigger(s),
  }),
  "creates the trigger with Workspace": async (s) => ({
    save: async () => (await s.make(s.pat, s.CONFIGS.schedule, { access: "workspace", accounts: [s.mail] })).id,
    hold: holdAgent(s),
  }),
  "approves a proposal that opens it, then applied": async (s) => {
    const p = await proposed(s, s.pat, [{ tool: "triggers_update", input: { id: s.id, access: "workspace" } }]);
    expect((await p.read()).items[0]).toMatchObject({ accounts: [{ tool: s.mail, name: "Mail" }] });
    const save = async () => {
      await p.answer("allow", { accounts: [{ item: 0, shown: await s.shown(s.pat, [s.mail]) }] });
      expect(await p.apply()).toMatchObject({ ok: true, output: { items: [{ outcome: "made" }] } });
      return s.id;
    };
    return { save, hold: holdTrigger(s) };
  },
};

test.each(Object.keys(OPENINGS).flatMap((how) => (["the gift", "the opening"] as const).map((first) => [how, first] as const)))(
  "a colleague gives the agent another tool of private accounts while the owner %s on a page that named Mail alone: no Job of the workspace uses it, %s first",
  async (how, first) => {
    const s = await setup();
    const { save, hold } = await OPENINGS[how]!(s);
    let id = "";
    const open = async () => (id = await save());
    const give = () => s.diary.give(s.mail, s.diary.id);
    const [a, b] = first === "the gift" ? [give, open] : [open, give];
    // The gift first is saved as the page is still open, and the opening waits for its row meanwhile.
    if (first === "the gift" && how.startsWith("creates")) for (const work of [a, b]) await work();
    else expect(await raced(s.db, hold, a, b)).toEqual([null, null]);
    expect(await s.uses(id)).toEqual(MAIL_ALONE(s));
    await s.allowAccount(s.pat, id, [s.mail, s.diary.id]);
    expect(await s.uses(id)).toEqual(["read", "read", undefined]);
  },
);

test("opening a trigger, or allowing it again, carries over nothing it was for before: a tool given back needs allowing", async () => {
  const s = await setup();
  await s.diary.give(s.mail, s.diary.id);
  for (const open of [
    () => s.update(s.pat, s.id, { access: "workspace", accounts: [s.mail] }),
    // A page left open names one the agent has no more: not for that one either.
    () => s.update(s.pat, s.id, { access: "workspace", accounts: [s.mail, s.diary.id] }),
    async () => {
      await s.update(s.pat, s.id, { access: "workspace", accounts: [] });
      await s.allowAccount(s.pat, s.id, [s.mail]);
    },
  ]) {
    // Private, it is for both.
    await s.update(s.pat, s.id, { access: "private" });
    expect((await s.row(s.id)).privateOpenedFor).toContain(s.diary.id);
    await s.diary.give(s.mail);
    await open();
    await s.diary.give(s.mail, s.diary.id);
    expect(await s.uses()).toEqual(MAIL_ALONE(s));
  }
});

test("on Stem, a trigger open to others has its accounts allowed only with Change workspace settings", async () => {
  const s = await setup();
  await call(router.triggers.update, { id: s.id, access: "workspace" }, { context: s.pat });
  await s.db.update(agents).set({ builtIn: "assistant" }).where(eq(agents.id, s.agent.id));
  await expect(s.allowAccount(s.pat, s.id, [s.mail])).rejects.toMatchObject({ code: "FORBIDDEN", data: { key: "agent.guard.settings" } });
});

test("an opening that names no account is for none, from a page and from a card, whatever it was for before; a save that sets no access keeps it", async () => {
  const s = await setup();
  await call(router.triggers.update, { id: s.id, access: "workspace" }, { context: s.pat });
  expect(await s.uses()).toEqual([expect.stringMatching(NOBODY), expect.stringMatching(NOBODY), [s.mail]]);
  await call(router.triggers.allowAccount, { id: s.id, access: "workspace" }, { context: s.pat });
  expect((await s.uses())[0]).toMatch(NOBODY);
  await s.allowAccount(s.pat, s.id, [s.mail]);
  // With the access it has too.
  await call(router.triggers.update, { id: s.id, access: "workspace", name: "Noon" }, { context: s.pat });
  expect((await s.uses())[0]).toMatch(NOBODY);
  await s.allowAccount(s.pat, s.id, [s.mail]);
  await call(router.triggers.update, { id: s.id, name: "Night" }, { context: s.pat });
  // A colleague's save changes nothing of it, whatever it names.
  await s.update(s.sam, s.id, { access: "workspace", accounts: [] });
  expect((await s.uses())[0]).toBe("read");

  await s.update(s.pat, s.id, { access: "private" });
  await s.diary.give();
  const p = await proposed(s, s.pat, [{ tool: "triggers_update", input: { id: s.id, access: "workspace" } }]);
  expect((await p.read()).items[0]).not.toHaveProperty("accounts");
  await p.answer("allow");
  await s.diary.give(s.mail);
  await p.apply();
  expect((await s.uses())[0]).toMatch(NOBODY);
});

test.each(["workspace", "private"] as const)(
  "an access saved (%s) while the agent lacks the tool ends its use: given back, it needs allowing",
  async (access) => {
    const s = await setup();
    await s.allowAccount(s.pat, s.id, [s.mail]);
    expect(await s.says(s.id)).toBe("read");
    await s.give(s.owner, "shared");
    // A page left open names Mail still.
    await s.update(s.pat, s.id, { access, accounts: [s.mail] });
    await s.give(s.owner, "mail", "shared");
    expect(await s.says(s.id)).toMatch(NOBODY);
    expect((await call(router.triggers.get, { id: s.id }, { context: s.pat })).withoutAccount).toEqual([s.mail]);
    await s.allowAccount(s.pat, s.id, [s.mail]);
    expect(await s.says(s.id)).toBe("read");
  },
);

test("allowing an account is refused when who can open the trigger changed since the form loaded", async () => {
  const s = await setup();
  await s.update(s.pat, s.id, { access: "private", accounts: [] });
  // The form loaded it Private; meanwhile it is opened to the workspace, for no account.
  await s.update(s.pat, s.id, { access: "workspace", accounts: [] });
  const before = await s.uses();
  const allow = (access: "private" | "workspace") => s.allowAccount(s.pat, s.id, [s.mail], access);
  await expect(allow("private")).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("look at it again") });
  expect(await s.uses()).toEqual(before);
  await allow("workspace");
  expect(await s.uses()).not.toEqual(before);
  // Made Private meanwhile: refused too.
  await s.update(s.pat, s.id, { access: "private", accounts: [] });
  const after = await s.row(s.id);
  await expect(allow("workspace")).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await s.row(s.id)).toEqual(after);
});

test("an approval that names no account keeps none, though the item carries some already", async () => {
  const s = await setup();
  const p = await proposed(s, s.pat, [{ tool: "triggers_update", input: { id: s.id, access: "workspace" } }]);
  const stored = async () => (await s.db.select().from(proposals).where(eq(proposals.id, p.proposalId)))[0]!.items;
  const carried = (await stored()).map((item) => ({ ...item, accounts: [{ tool: s.mail, signIn: "signin_x" }] }));
  await s.db.update(proposals).set({ items: carried }).where(eq(proposals.id, p.proposalId));
  await p.answer("allow", { accounts: [] });
  expect((await stored())[0]).not.toHaveProperty("accounts");
  expect(await p.apply()).toMatchObject({ ok: true });
  expect((await s.uses())[0]).toMatch(NOBODY);
});

test("a proposal's card names the private accounts of each trigger it opens, as the items before it leave its agent; an agent names none itself", async () => {
  const s = await setup();
  const p = await proposed(s, s.pat, [
    { tool: "agents_update", input: { id: s.agent.id, name: "Clerk", harnessId: s.harnessId, systemPrompt: "", toolIds: [s.mail, s.diary.id] } },
    { tool: "triggers_create", input: { agentId: s.agent.id, ...CREATED } },
    { tool: "triggers_update", input: { id: s.id, access: "workspace" } },
    { tool: "triggers_update", input: { id: s.id, name: "Noon" } },
  ]);
  const [mail] = await s.shown(s.pat, [s.mail]);
  const [diary] = await s.shown(s.pat, [s.diary.id]);
  const both = [
    { ...diary, name: "Diary" },
    { ...mail, name: "Mail" },
  ];
  const { items } = await p.read();
  expect(items.map((i) => ("accounts" in i ? i.accounts : undefined))).toEqual([undefined, both, both, undefined]);
  const naming = { tool: "triggers_create", input: { agentId: s.agent.id, ...CREATED, accounts: ["tool_x"] } };
  await expect(proposed(s, s.pat, [naming])).rejects.toThrow('Unrecognized key: "accounts"');
  await p.answer("allow", {
    accounts: [
      { item: 1, shown: await s.shown(s.pat) },
      { item: 2, shown: await s.shown(s.pat, [s.mail]) },
    ],
  });
  expect(await p.apply()).toMatchObject({ ok: true, output: { items: Array(4).fill({ outcome: "made" }) } });
  const [made] = await s.db.select().from(triggers).where(eq(triggers.name, CREATED.name));
  const toolsOf = async (id: string) => (await s.row(id)).privateOpenedFor.filter((x) => [s.mail, s.diary.id].includes(x)).toSorted();
  expect([await toolsOf(made!.id), await toolsOf(s.id)]).toEqual([[s.mail, s.diary.id].toSorted(), [s.mail]]);
});

test("a consult from a workspace trigger whose agent lost the tool since its owner allowed it doesn't use their account; given back, it does", async () => {
  const s = await setup();
  await s.update(s.pat, s.id, { access: "workspace" });
  const scout = await call(router.agents.create, { ...s.clerk, name: "Scout", toolIds: [s.mail] }, { context: s.owner });
  const job = await s.fire("schedule", s.id);
  const consulted = await s.db.transaction((tx) =>
    s.owner.engine.createJob(tx, {
      ...{ ownerId: "pat", agentId: scout.id, rootId: job.rootId! },
      cause: { kind: "consult", questionId: "q", jobId: job.id, depth: 1 },
      firing: { type: "consult", questionId: "q", outputs: {} },
    }),
  );
  await s.allowAgent("pat", s.mail, scout.id);
  const installed = new InstalledTools(s.db, s.owner.secrets, s.owner.tools);
  const says = async () => {
    const [mail] = await s.db.select().from(tools).where(eq(tools.id, s.mail));
    const called = await installed.call(mail!, { runId: consulted, agentId: scout.id }, "list", {}, { signal: AbortSignal.timeout(5000) });
    return called.ok ? called.result.text : storedSentence(called.error);
  };
  expect(await says()).toBe("read");
  await s.give(s.owner, "shared");
  expect(await says()).toMatch(NOBODY);
  // By a skill, too.
  const words = { name: "mail", description: "Mail", instructions: "Read it.", requiredToolIds: [s.mail] };
  const { packageId } = await call(router.skills.create, words, { context: s.owner });
  await call(router.agents.update, { ...s.clerk, id: s.agent.id, toolIds: [], skillPackageIds: [packageId] }, { context: s.owner });
  expect(await says()).toBe("read");
});

test("taken over and made private in one save: what waits is refused, the walk is dropped, what is there already is a baseline, and no Job is its new owner's", async () => {
  const s = await calling();
  await s.signIn("sam");
  const { id } = await s.make(s.pat, s.poll("mail"), { access: "workspace" });
  await s.update(s.pat, id, { rateCap: 1 });
  const tick = async () => {
    s.time.add(6 * MINUTE);
    await s.scheduler.tick();
  };
  await tick();
  s.mailbox.push({ id: "m1" }, { id: "m2" });
  await tick();
  expect(await s.itemsOf(id)).toEqual({ m1: "started", m2: "deferred" });
  const at = s.time.now().toISOString();
  await s.db
    .update(triggers)
    .set({ pollCursor: { lastPoll: at, startedAt: at, token: "next" } })
    .where(eq(triggers.id, id));
  await s.update(s.sam, id, { takeOver: true, access: "private", rateCap: 60 });
  expect(await s.itemsOf(id)).toEqual({ m1: "started", m2: "refused" });
  expect(await s.row(id)).toMatchObject({ ownerId: "sam", access: "private", privateOpenedBy: "sam", pollCursor: null, lastCheckedAt: null });
  s.mailbox.push({ id: "m3" });
  await tick();
  expect(await s.itemsOf(id)).toEqual({ m1: "started", m2: "refused", m3: "baseline" });
  expect((await s.jobsOf(id)).map((r) => r.ownerId)).toEqual(["pat"]);
  // It is Sam's from there on.
  s.mailbox.push({ id: "m4" });
  await tick();
  expect((await s.jobsOf(id)).map((r) => r.ownerId).toSorted()).toEqual(["pat", "sam"]);
});

test("a trigger taken over during its Job's call with a private account: the Job doesn't get the result", async () => {
  const s = await setup();
  await s.update(s.pat, s.id, { access: "workspace" });
  expect(await s.says(s.id)).toBe("read");
  vi.spyOn(s.owner.tools, "callAction").mockImplementation(async () => {
    await s.update(s.sam, s.id, { takeOver: true });
    return { text: "read", isError: false } as never;
  });
  expect(await s.says(s.id)).toMatch(/its result isn't given here/);
  expect((await s.row(s.id)).ownerId).toBe("sam");
});

test("a poll of a shared account under way as someone takes the trigger over records nothing for them", async () => {
  const s = await calling();
  const { id } = await s.make(s.pat, s.poll("shared"), { access: "workspace" });
  await s.scheduler.tick();
  s.mailbox.push({ id: "m1" });
  s.during.call = async () => {
    delete s.during.call;
    await s.update(s.sam, id, { takeOver: true });
  };
  s.time.add(6 * MINUTE);
  await s.scheduler.tick();
  expect([(await s.row(id)).ownerId, await s.itemsOf(id), await s.jobsOf(id)]).toEqual(["sam", {}, []]);
  expect(await s.lastPoll(id)).toMatchObject({ status: "skipped", fresh: 0 });
  // The next one finds it, for its owner of then.
  s.time.add(6 * MINUTE);
  await s.scheduler.tick();
  expect((await s.db.select().from(runs).where(eq(runs.triggerId, id))).map((r) => r.ownerId)).toEqual(["sam"]);
});

test("a poll that waits for another of its runner's tool calls nothing once someone took its trigger over meanwhile", async () => {
  const s = await calling();
  const [harness] = await s.db.select().from(harnesses).where(eq(harnesses.id, s.harnessId));
  await s.db
    .update(tools)
    .set({ kind: "runner", runnerId: harness!.runnerId, runnerTool: "mail", url: null, transport: null, auth: "none" })
    .where(eq(tools.id, s.toolIds.shared));
  const ids = [await s.make(s.pat, s.poll("shared"), { access: "workspace" }), await s.make(s.pat, s.poll("shared"), { access: "workspace" })].map((t) => t.id);
  let waits = "";
  s.during.call = async () => {
    delete s.during.call;
    waits = ids.find((id) => id !== (s.calls[0]!.work as { triggerId: string }).triggerId)!;
    await s.update(s.sam, waits, { takeOver: true });
  };
  await s.scheduler.tick();
  expect([s.calls.length, (await s.lastPoll(waits))!.status]).toEqual([1, "skipped"]);
});
