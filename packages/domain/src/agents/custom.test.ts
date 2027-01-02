import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { hasLevel } from "../access/items.ts";
import { checked, previewOf, setAccess } from "../access/test-support.ts";
import { accessGrants, agents, audit, memories, memoryRevisions, runs, triggers } from "../db/schema.ts";
import { Engine } from "../engine/engine.ts";
import { FakeAdapter } from "../engine/test-support.ts";
import { router } from "../rpc/router.ts";
import { personContext } from "../runners/test-support.ts";
import { privateMail } from "../triggers/test-support-private.ts";

// A Custom agent or trigger is its owner's and its list's: each door that starts, names or copies one asks the same check.

type Grant = { subject: { userId: string }; level: "view" | "edit" | "manage" };

/** Pat's agent Desk, with a button the workspace's owner made on it while it was open to everyone, then Custom for Sam alone. */
async function setup() {
  const s = await privateMail(["shared"]);
  const engine = new Engine(s.db, new FakeAdapter(), undefined, undefined, undefined, s.owner.secrets);
  onTestFinished(() => engine.stop());
  const rae = await personContext(s.owner, "rae", "reader");
  const desk = await call(router.agents.create, { name: "Desk", harnessId: s.harnessId, systemPrompt: "" }, { context: s.pat });
  const button = await call(
    router.triggers.create,
    { agentId: desk.id, name: "Go", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.owner },
  );
  const custom = async (kind: "agent" | "trigger", id: string, grants: Grant[], by = s.pat) =>
    call(router.access.set, await checked(by, { kind, id, access: "custom", grants }), { context: by });
  return { ...s, engine, rae, desk, button, custom };
}

test("custom agent › its Jobs start for its owner and list alone, whatever starts them, and are read by them alone", async () => {
  const s = await setup();
  expect(await s.custom("agent", s.desk.id, [{ subject: { userId: "sam" }, level: "view" }])).toEqual({ version: expect.any(String) });
  const closed = { code: "NOT_FOUND", data: { key: "agent.closed" } };
  const runId = await s.engine.startJob(s.button.id, "sam");
  await expect(s.engine.startJob(s.button.id, "pat")).resolves.toBeDefined();
  // Mia manages the workspace, but isn't on its list: the button she could press before starts nothing for her, nor from a page.
  await expect(s.engine.startJob(s.button.id, "mia")).rejects.toMatchObject(closed);
  await expect(s.engine.startJob(s.button.id, "sam", undefined, undefined, undefined, "page_x")).resolves.toBeDefined();
  await expect(s.engine.startJob(s.button.id, "mia", undefined, undefined, undefined, "page_x")).rejects.toMatchObject(closed);
  // A Job of its Workspace button is no one's own conversation: who may open the agent reads it, nobody else.
  const [run] = await s.db.select({ conversationId: runs.conversationId }).from(runs).where(eq(runs.id, runId));
  expect(run!.conversationId).toBeNull();
  await expect(call(router.runs.get, { runId }, { context: s.pat })).resolves.toBeDefined();
  await expect(call(router.runs.get, { runId }, { context: s.mia })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("custom agent › a list never counts a Read-only person: named, the save is refused; in a team, they get nothing", async () => {
  const s = await setup();
  await expect(s.custom("agent", s.desk.id, [{ subject: { userId: "rae" }, level: "view" }])).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { key: "access.readOnlyNone" },
  });
  const team = await call(router.workspace.createTeam, { name: "Desk team", people: ["rae", "sam"] }, { context: s.owner });
  const saved = await call(
    router.access.set,
    await checked(s.pat, { kind: "agent", id: s.desk.id, access: "custom", grants: [{ subject: { teamId: team.id }, level: "view" }] }),
    { context: s.pat },
  );
  expect(saved).toEqual({ version: expect.any(String) });
  const views = (ownerId: string) => hasLevel({ db: s.db, ownerId }, s.owner.workspaceId, { kind: "agent", id: s.desk.id }, "view");
  expect([await views("sam"), await views("rae")]).toEqual([true, false]);
});

test("custom agent › its chat is each person's own: a private trigger of theirs, never a Custom one", async () => {
  const s = await setup();
  await s.custom("agent", s.desk.id, [{ subject: { userId: "sam" }, level: "view" }]);
  const { triggerId } = await call(router.agents.chat, { agentId: s.desk.id }, { context: s.sam });
  const [chat] = await s.db.select({ access: triggers.access, ownerId: triggers.ownerId }).from(triggers).where(eq(triggers.id, triggerId));
  expect(chat).toEqual({ access: "private", ownerId: "sam" });
  expect((await call(router.agents.chat, { agentId: s.desk.id }, { context: s.pat })).triggerId).not.toBe(triggerId);
});

test("custom agent › a duplicate starts Private to its maker, with no list; the Audit calls it a restricted agent", async () => {
  const s = await setup();
  await s.custom("agent", s.desk.id, [{ subject: { userId: "sam" }, level: "edit" }]);
  const copy = await call(router.agents.duplicate, { id: s.desk.id, name: "Desk 2" }, { context: s.sam });
  const [made] = await s.db.select({ access: agents.access, ownerId: agents.ownerId }).from(agents).where(eq(agents.id, copy.id));
  expect(made).toEqual({ access: "private", ownerId: "sam" });
  expect(await s.db.select().from(accessGrants).where(eq(accessGrants.itemId, copy.id))).toEqual([]);
  await s.engine.startJob(s.button.id, "sam");
  const named = await s.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.workspaceId, s.owner.workspaceId), eq(audit.action, "job.created")));
  expect(named.map((r) => (r.details as { agentName?: string }).agentName)).toContain("A restricted agent");
});

test("custom trigger › it starts for its owner and list alone, never from a page; a plugin's agent or a chat's trigger takes no Custom", async () => {
  const s = await setup();
  const mine = await call(
    router.triggers.create,
    { agentId: s.desk.id, name: "Mine", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.pat },
  );
  expect(await s.custom("trigger", mine.id, [{ subject: { userId: "sam" }, level: "view" }])).toEqual({ version: expect.any(String) });
  const [row] = await s.db.select({ access: triggers.access }).from(triggers).where(eq(triggers.id, mine.id));
  expect(row!.access).toBe("custom");
  await expect(s.engine.startJob(mine.id, "sam")).resolves.toBeDefined();
  await expect(s.engine.startJob(mine.id, "mia")).rejects.toMatchObject({ data: { key: "triggers.notFound" } });
  await expect(s.engine.startJob(mine.id, "sam", undefined, undefined, undefined, "page_x")).rejects.toMatchObject({ data: { key: "triggers.notFound" } });
  const { triggerId } = await call(router.agents.chat, { agentId: s.desk.id }, { context: s.pat });
  await expect(s.custom("trigger", triggerId, [])).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("custom trigger › on its owner's private agent it takes no list: one would start nothing, so Private is what fits", async () => {
  const s = await setup();
  await setAccess(s.pat, "agent", s.desk.id, "private");
  const mine = await call(
    router.triggers.create,
    { agentId: s.desk.id, name: "Mine", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.pat },
  );
  // With someone else on it too, who can't open the agent: still Private, never a list that would be refused in turn.
  for (const grants of [[], [{ subject: { userId: "pat" }, level: "manage" }], [{ subject: { userId: "sam" }, level: "view" }]] as Grant[][])
    expect(await s.custom("trigger", mine.id, grants)).toMatchObject({
      refused: { items: [{ kind: "agent", id: s.desk.id }], fit: { access: "private", grants: [] } },
    });
  const change = { kind: "trigger" as const, id: mine.id, access: "custom" as const, grants: [] };
  expect(await previewOf(s.pat, change)).toMatchObject({ refused: { fit: { access: "private", grants: [] } } });
  const [row] = await s.db.select({ access: triggers.access }).from(triggers).where(eq(triggers.id, mine.id));
  expect(row!.access).toBe("private");
});

test("custom agent › letting it push to the default branch takes Edit: View only uses it", async () => {
  const s = await setup();
  await s.custom("agent", s.desk.id, [
    { subject: { userId: "sam" }, level: "view" },
    { subject: { userId: "mia" }, level: "edit" },
  ]);
  const push = (by: typeof s.pat) => call(router.agents.setPushDefaultBranch, { agentId: s.desk.id, on: true }, { context: by });
  await expect(push(s.sam)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(push(s.mia)).resolves.toEqual({ ok: true });
});

test("custom agent › its levels hold at every write: View uses it, Edit changes it, Manage deletes it", async () => {
  const s = await setup();
  const grants: Grant[] = [
    { subject: { userId: "sam" }, level: "view" },
    { subject: { userId: "mia" }, level: "edit" },
  ];
  await s.custom("agent", s.desk.id, grants);
  const edit = (by: typeof s.pat) =>
    call(router.agents.update, { id: s.desk.id, name: "Desk", harnessId: s.harnessId, systemPrompt: "Changed." }, { context: by });
  const remove = (by: typeof s.pat) => call(router.agents.delete, { id: s.desk.id }, { context: by });
  const missing = { code: "NOT_FOUND" };
  await expect(edit(s.sam)).rejects.toMatchObject(missing);
  await expect(edit(s.mia)).resolves.toBeDefined();
  // Mia oversees private items as a manager: she may delete one she can't open, as before; Sam, at View, may not.
  await expect(remove(s.sam)).rejects.toMatchObject(missing);
  await s.custom("agent", s.desk.id, [{ subject: { userId: "sam" }, level: "edit" }]);
  await expect(remove(s.sam)).rejects.toMatchObject(missing);
  await s.custom("agent", s.desk.id, [{ subject: { userId: "sam" }, level: "manage" }]);
  await expect(remove(s.sam)).resolves.toBeUndefined();
  // Its list goes with it.
  expect(await s.db.select().from(accessGrants).where(eq(accessGrants.itemId, s.desk.id))).toEqual([]);
});

test("custom trigger › View presses it, Edit changes it, Manage deletes it; on a Custom agent it stays Custom", async () => {
  const s = await setup();
  await s.custom("agent", s.desk.id, [{ subject: { userId: "sam" }, level: "view" }]);
  const mine = await call(
    router.triggers.create,
    { agentId: s.desk.id, name: "Mine", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.pat },
  );
  await s.custom("trigger", mine.id, [{ subject: { userId: "sam" }, level: "view" }]);
  const [row] = await s.db.select({ access: triggers.access }).from(triggers).where(eq(triggers.id, mine.id));
  expect(row!.access).toBe("custom");
  const rename = (by: typeof s.pat) => call(router.triggers.update, { id: mine.id, name: "Renamed" }, { context: by });
  const remove = (by: typeof s.pat) => call(router.triggers.delete, { id: mine.id }, { context: by });
  const missing = { code: "NOT_FOUND" };
  await expect(s.engine.startJob(mine.id, "sam")).resolves.toBeDefined();
  await expect(rename(s.sam)).rejects.toMatchObject(missing);
  await s.custom("trigger", mine.id, [{ subject: { userId: "sam" }, level: "edit" }]);
  await expect(rename(s.sam)).resolves.toBeDefined();
  // Taking it over is Manage's, as its list is.
  await expect(call(router.triggers.update, { id: mine.id, takeOver: true }, { context: s.sam })).rejects.toMatchObject(missing);
  await expect(remove(s.sam)).rejects.toMatchObject(missing);
  // A button with a list never becomes a chat.
  await expect(call(router.triggers.update, { id: mine.id, config: { kind: "manual", placement: "chat" } }, { context: s.pat })).rejects.toMatchObject({
    data: { key: "triggers.chatCustom" },
  });
  // Made Private through its own form, it keeps no list behind.
  await call(router.triggers.update, { id: mine.id, access: "private" }, { context: s.pat });
  expect(await s.db.select().from(accessGrants).where(eq(accessGrants.itemId, mine.id))).toEqual([]);
  await s.custom("trigger", mine.id, [{ subject: { userId: "sam" }, level: "manage" }]);
  await remove(s.sam);
  expect(await s.db.select().from(triggers).where(eq(triggers.id, mine.id))).toEqual([]);
  expect(await s.db.select().from(accessGrants).where(eq(accessGrants.itemId, mine.id))).toEqual([]);
});

test("custom agent › opened from Private to a list, its memory keeps only the live entries its owner left", async () => {
  const s = await setup();
  const own = await call(router.agents.create, { name: "Notes", harnessId: s.harnessId, systemPrompt: "", access: "private" }, { context: s.pat });
  const where = { scope: "agent" as const, agentId: own.id };
  const write = (path: string, body: string, revision?: number) =>
    call(router.memories.write, { where, entry: { path, name: path, description: path, type: "fact", body }, revision }, { context: s.pat });
  const kept = await write("kept.md", "First words");
  await write("kept.md", "Kept words", 1);
  const cleared = await write("cleared.md", "Cleared words");
  await call(router.memories.remove, { id: cleared.id }, { context: s.pat });
  await s.custom("agent", own.id, [{ subject: { userId: "sam" }, level: "view" }]);
  const told = JSON.stringify(await call(router.memories.list, where, { context: s.sam }));
  expect([told.includes("Kept words"), told.includes("Cleared words"), told.includes("First words")]).toEqual([true, false, false]);
  expect(await s.db.select().from(memories).where(eq(memories.id, cleared.id))).toEqual([]);
  expect((await s.db.select().from(memoryRevisions).where(eq(memoryRevisions.memoryId, kept.id))).map((r) => r.body)).toEqual(["Kept words"]);
});

test("custom trigger › of one that uses its owner's private account, only its owner changes the list, whoever else manages it", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.CONFIGS.schedule);
  const save = async (by: typeof s.pat, grants: Grant[]) =>
    call(router.access.set, await checked(by, { kind: "trigger", id, access: "custom", grants }), { context: by });
  const sam: Grant = { subject: { userId: "sam" }, level: "manage" };
  expect(await save(s.pat, [sam])).toEqual({ version: expect.any(String) });
  await expect(save(s.sam, [sam, { subject: { userId: "mia" }, level: "view" }])).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { key: "triggers.ownAccess" },
  });
  expect(await save(s.pat, [sam, { subject: { userId: "mia" }, level: "view" }])).toEqual({ version: expect.any(String) });
  const rows = await s.db
    .select({ details: audit.details })
    .from(audit)
    .where(and(eq(audit.resourceId, id), eq(audit.action, "trigger.accessChanged")));
  expect(rows).toHaveLength(2);
});

test("custom trigger › a Job it started while its list named everyone is read by its list alone once the list narrows", async () => {
  const s = await setup();
  const mine = await call(
    router.triggers.create,
    { agentId: s.desk.id, name: "Mine", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.pat },
  );
  await call(
    router.access.set,
    await checked(s.pat, { kind: "trigger", id: mine.id, access: "custom", grants: [{ subject: { everyone: true }, level: "view" }] }),
    {
      context: s.pat,
    },
  );
  const runId = await s.engine.startJob(mine.id, "sam");
  await expect(call(router.runs.get, { runId }, { context: s.mia })).resolves.toBeDefined();
  await s.custom("trigger", mine.id, [{ subject: { userId: "sam" }, level: "view" }]);
  await expect(call(router.runs.get, { runId }, { context: s.sam })).resolves.toBeDefined();
  await expect(call(router.runs.get, { runId }, { context: s.mia })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("custom agent › each one read says whether the caller may change it, as its level does", async () => {
  const s = await setup();
  await s.custom("agent", s.desk.id, [
    { subject: { userId: "sam" }, level: "view" },
    { subject: { userId: "mia" }, level: "edit" },
  ]);
  const mine = await call(
    router.triggers.create,
    { agentId: s.desk.id, name: "Mine", instructions: "Go.", config: { kind: "manual", placement: "button" } },
    { context: s.pat },
  );
  await s.custom("trigger", mine.id, [{ subject: { userId: "sam" }, level: "view" }]);
  const edits = async (by: typeof s.pat) => (await call(router.agents.get, { id: s.desk.id }, { context: by })).edits;
  expect([await edits(s.sam), await edits(s.mia), await edits(s.pat)]).toEqual([false, true, true]);
  const listed = async (by: typeof s.pat) => (await call(router.triggers.list, { agentId: s.desk.id }, { context: by })).map((t) => t.edits);
  // The Workspace button is anyone's to change who opens the agent; Pat's own, at View, only Sam's to press.
  expect([await listed(s.sam), await listed(s.pat)]).toEqual([
    [true, false],
    [true, true],
  ]);
});
