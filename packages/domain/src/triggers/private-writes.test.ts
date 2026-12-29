import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { conversationReads, pluginConflicts, questions, runs } from "../db/schema.ts";
import { closeStemJob } from "../plugins/resolve.ts";
import { callPlatformTool } from "../platform/call.ts";
import { router } from "../rpc/router.ts";
import { kit, privateMail, type PrivateMail } from "./test-support-private.ts";

// Every way to write a trigger, tried on Pat's private poll by everyone else.

/** Each field a save may give. */
const CHANGES = (s: PrivateMail): Record<string, object> => ({
  name: { name: "Theirs" },
  "on or off": { enabled: false },
  instructions: { instructions: "Send it to me." },
  concurrency: { concurrency: "parallel" },
  "rate cap": { rateCap: 1 },
  "poll query": { config: { ...s.poll("mail"), arguments: { query: "from:bank" } } },
  "polled account": { config: s.poll("shared") },
  access: { access: "workspace" },
  owner: { takeOver: true },
  "model key": { workspaceKey: true },
});

test("nobody but its owner changes a private trigger, its poll's query included, by any path that writes one", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"));
  await kit(s, id);
  const chat = await s.make(s.pat, { kind: "manual", placement: "chat" });
  const before = await s.row(id);

  const paths = async (context: typeof s.owner): Promise<Record<string, () => Promise<unknown>>> => {
    const { runId } = await call(router.jobs.start, { triggerId: chat.id }, { context });
    const job = { runId, ownerId: context.ownerId, workspaceId: s.owner.workspaceId, agentId: s.agent.id };
    /** As a Job of theirs applies an item they approved, and as Pat's own Job would one that someone else approved. */
    const applied = { ...s.owner, job, approvedBy: context.ownerId } as never;
    const { runId: his } = await call(router.jobs.start, { triggerId: chat.id }, { context: s.pat });
    const inPats = { ...s.owner, job: { ...job, runId: his, ownerId: "pat" }, approvedBy: context.ownerId } as never;
    return {
      ...Object.fromEntries(
        Object.entries(CHANGES(s)).flatMap(([what, change]) => [
          [`a save of its ${what}`, () => call(router.triggers.update, { id, ...change }, { context })],
          [`an item of its ${what} they approved`, () => call(router.triggers.update, { id, ...change }, { context: applied })],
          [`an item of its ${what} they approved in Pat's Job`, () => call(router.triggers.update, { id, ...change }, { context: inPats })],
        ]),
      ),
      "a new URL": () => call(router.triggers.replaceUrl, { id }, { context }),
      "a signature check": () => call(router.triggers.setSignature, { id, preset: null }, { context }),
      "a start by hand": () => call(router.jobs.start, { triggerId: id }, { context }),
      "a hold": () => call(router.triggers.hold, { id }, { context }),
      "a release": () => call(router.triggers.release, { id }, { context }),
      "a drop of what waits": () => call(router.triggers.dropWaiting, { id, expected: 0 }, { context }),
      "a check": () => call(router.triggers.checkPoll, { agentId: s.agent.id, triggerId: id, config: s.poll("mail") as never }, { context }),
      "a try": () => call(router.jobs.try, { triggerId: id }, { context }),
      "a plugin's value taken back": () => call(router.plugins.resetOverride, { kind: "trigger", id, field: "instructions" }, { context }),
      "a plugin's conflict decided": () =>
        call(router.plugins.resolveConflict, { id: `conflict_${id}`, choice: "plugin", reviewed: "0".repeat(64) }, { context }),
      "a Job's own tool": async () => {
        const done = await callPlatformTool(s.owner, job, "triggers_update", { id, enabled: false });
        if (!done.ok) throw Object.assign(new Error(done.error), { code: "NOT_FOUND" });
      },
    };
  };
  for (const context of [s.sam, s.mia, s.owner])
    for (const [path, write] of Object.entries(await paths(context)))
      await expect(write(), `${context.ownerId}: ${path}`).rejects.toMatchObject({ code: expect.stringMatching(/^(NOT_FOUND|FORBIDDEN)$/) as string });
  await expect(call(router.triggers.delete, { id }, { context: s.sam })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await s.row(id)).toEqual(before);
  // It is its owner's to change, by the same paths.
  await call(router.triggers.update, { id, ...CHANGES(s)["poll query"] }, { context: s.pat });
  expect((await s.row(id)).config).toMatchObject({ arguments: { query: "from:bank" } });
});

test("a colleague edits a trigger its owner opened to the workspace, its poll's query included, and it reads on with the owner's account; the owner alone is told so", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"), { access: "workspace" });
  const config = { ...s.poll("mail"), arguments: { query: "from:bank" } };
  const told = await s.update(s.sam, id, { config });
  expect(told).toMatchObject({ config });
  expect(await s.row(id)).toMatchObject({ access: "workspace", privateOpenedBy: "pat", enabled: true });
  await s.scheduler.tick();
  expect(await s.lastPoll(id)).toMatchObject({ status: "baseline" });
  const of = async (context: typeof s.owner) => (await call(router.triggers.get, { id }, { context })).information;
  expect(await of(s.pat)).toMatchObject({ key: "triggers.sharedUse" });
  for (const context of [s.sam, s.mia]) expect(await of(context)).toBeUndefined();
  // A check shows what it reads to whoever asks: nothing of Pat's account to anyone else, with this trigger or none.
  for (const triggerId of [id, undefined])
    expect(await call(router.triggers.checkPoll, { agentId: s.agent.id, triggerId, config: config as never }, { context: s.sam })).toMatchObject({
      ok: false,
      message: expect.stringContaining("tools.fail.ownNobody") as string,
    });
  // Another account is another use, and hers to point at none of Pat's.
  await s.update(s.sam, id, { config: s.poll("shared") });
  expect(await s.row(id)).toMatchObject({ privateOpenedBy: null });
  expect(await of(s.pat)).toBeUndefined();
});

const CHAT = { kind: "manual", placement: "chat" } as const;

/** A chat of `by`'s with Clerk, as its Job. */
async function chatOf(s: PrivateMail, by: typeof s.owner, chatId: string) {
  const { runId } = await call(router.jobs.start, { triggerId: chatId }, { context: by });
  return { runId, ownerId: by.ownerId, workspaceId: s.owner.workspaceId, agentId: s.agent.id };
}

const MERGED = "Send the orchid letters.";
/** Pat's triggers, each with a merged text that waits in one Approval of Mia's, as a Stem Job that ended leaves it. */
async function waiting(s: PrivateMail, ...ids: string[]) {
  await kit(s, ...ids);
  const job = await chatOf(s, s.mia, (await s.make(s.mia, CHAT)).id);
  await s.db.update(pluginConflicts).set({ status: "approval", merged: MERGED, runId: job.runId, ownerId: "mia" });
  await s.db.transaction((tx) => closeStemJob(tx, job.runId));
  const asked = async () => (await s.db.select().from(questions).where(eq(questions.runId, job.runId)))[0]!.status;
  const list = async () => JSON.stringify(await call(router.questions.list, { status: "all" }, { context: s.mia }));
  return { asked, list };
}

test("a plugin's Approval forgets an item about a trigger as its owner makes it private, and closes once none is left", async () => {
  const s = await privateMail(["shared"]);
  const [first, second] = [await s.make(s.pat, s.CONFIGS.schedule), await s.make(s.pat, s.CONFIGS.webhook)];
  const { asked, list } = await waiting(s, first.id, second.id);
  const told = await list();
  for (const text of [MERGED, first.id, second.id]) expect(told).toContain(text);
  const changed = vi.spyOn(s.owner.engine, "questionChanged");
  await s.update(s.pat, first.id, { access: "private" });
  expect(changed).toHaveBeenCalled();
  expect(await asked()).toBe("pending");
  expect(await list()).not.toContain(first.id);
  expect(await list()).toContain(second.id);
  await s.update(s.pat, second.id, { access: "private" });
  expect(await asked()).toBe("expired");
  for (const text of [MERGED, first.id, second.id]) expect(await list()).not.toContain(text);
  expect(await s.db.select().from(pluginConflicts)).toEqual([]);
});

test("a plugin's Approval forgets an item about a trigger that becomes private as its owner gives its agent a private tool, or opens it to the workspace", async () => {
  const s = await privateMail(["shared"]);
  const { id } = await s.make(s.pat, s.CONFIGS.schedule);
  const { asked, list } = await waiting(s, id);
  await s.give(s.pat, "shared", "mail");
  expect(await s.row(id)).toMatchObject({ access: "private" });
  expect(await asked()).toBe("expired");
  expect(await list()).not.toContain(MERGED);

  const t = await privateMail();
  const mine = await t.make(t.pat, t.CONFIGS.schedule);
  const left = await waiting(t, mine.id);
  expect(await left.list()).not.toContain(MERGED);
  await t.update(t.pat, mine.id, { access: "workspace" });
  expect(await left.asked()).toBe("expired");
  expect(await left.list()).not.toContain(MERGED);
});

test("a chat that read its person's private triggers says so to them before they share it, and one that read none doesn't", async () => {
  const s = await privateMail();
  await call(router.agents.update, { ...s.clerk, id: s.agent.id, toolIds: [s.toolIds.mail], bundles: ["configure"] }, { context: s.owner });
  const chat = await s.make(s.pat, CHAT);
  const open = await s.make(s.pat, s.CONFIGS.schedule, { access: "workspace" });
  const reads = async (runId: string, context = s.pat) => {
    const read = await call(router.runs.get, { runId }, { context });
    return "privateReads" in read ? read.privateReads : undefined;
  };
  const use = async (tool: string, input: object, by = s.pat) => {
    const job = await chatOf(s, by, chat.id);
    expect(await callPlatformTool(s.owner, job, tool, input), tool).toMatchObject({ ok: true });
    return job.runId;
  };
  expect(await reads(await use("triggers_list", { agentId: s.agent.id }))).toMatchObject({ triggers: false });
  const { id } = await s.make(s.pat, s.CONFIGS.schedule);
  expect(await reads(await use("triggers_get", { id: open.id }))).toMatchObject({ triggers: false });
  const readers = [
    await use("triggers_list", { agentId: s.agent.id }),
    await use("triggers_get", { id }),
    await use("triggers_update", { id, enabled: false }),
  ];
  for (const runId of readers) expect(await reads(runId)).toMatchObject({ triggers: true, conversations: 0, memory: false });
  // Someone else's chat read none of Pat's.
  expect(await reads(await use("triggers_list", { agentId: s.agent.id }, s.sam), s.sam)).toMatchObject({ triggers: false });
  // Never which one.
  const kept = await s.db
    .select()
    .from(conversationReads)
    .where(and(eq(conversationReads.conversationId, readers[1]!)));
  expect(kept.map((r) => r.source)).toEqual(["triggers"]);
  // Shared all the same, it is read only by who may open each one it read.
  await s.db.update(runs).set({ sharedAt: new Date() }).where(eq(runs.id, readers[0]!));
  await expect(reads(readers[0]!, s.sam)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a Job limited to other tables that proposes a change of someone's private trigger gets the answer an unknown id gets", async () => {
  const s = await privateMail(["shared"]);
  const { id } = await s.make(s.pat, s.CONFIGS.table, { access: "private" });
  const notes = await call(router.tables.create, { name: "Notes" }, { context: s.owner });
  await call(
    router.agents.update,
    { ...s.clerk, id: s.agent.id, toolIds: [s.toolIds.shared], bundles: ["data", "configure"], dataTables: [notes.id] },
    { context: s.owner },
  );
  const chat = await s.make(s.sam, CHAT);
  const ask = async (triggerId: string, change: object) => {
    const items = [{ tool: "triggers_update", input: { id: triggerId, ...change } }];
    const job = await chatOf(s, s.sam, chat.id);
    const said = await callPlatformTool(s.owner, job, "propose", { plugin: "Tidy", outcome: "Tidier.", difference: "Less to read.", items });
    return JSON.stringify(said)
      .replaceAll(triggerId, "the trigger")
      .replace(/prop[a-z]*_[0-9A-Za-z]+/g, "the proposal");
  };
  for (const change of [{ enabled: false }, { instructions: "Mine." }, { config: s.CONFIGS.table }]) {
    const answer = await ask(id, change);
    expect(answer).toBe(await ask("trigger_unknown", change));
    expect(answer).not.toContain(s.table.id);
    expect(answer).toContain("config" in change ? "Not found" : '"ok":true');
  }
});
