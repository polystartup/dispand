import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { audit, triggers } from "../db/schema.ts";
import { itemsView } from "../platform/proposals.ts";
import { router } from "../rpc/router.ts";
import type { TriggerConfig } from "./model.ts";
import { privateMail, type PrivateMail } from "./test-support-private.ts";

// A trigger that uses a private account: whose, who opens that, and who may see it then.

const use = async (s: PrivateMail, id: string) => {
  const { access, privateOpenedBy } = await s.row(id);
  return [access, privateOpenedBy];
};
const forbidden = (key: string) => ({ code: "FORBIDDEN", data: { key } });
const CHAT: TriggerConfig = { kind: "manual", placement: "chat" };

test("a trigger that uses a private account is made private, its use opened by its owner; one that uses none, and a chat, are the workspace's", async () => {
  const s = await privateMail();
  for (const config of Object.values(s.CONFIGS)) expect(await use(s, (await s.make(s.pat, config)).id), config.kind).toEqual(["private", "pat"]);
  // Asked for the workspace as its owner makes it, it uses their account all the same.
  expect(await use(s, (await s.make(s.pat, s.CONFIGS.schedule, { access: "workspace" })).id)).toEqual(["workspace", "pat"]);
  // Each person's chat uses their own account already.
  expect(await use(s, (await s.make(s.pat, CHAT)).id)).toEqual(["workspace", null]);
  await s.give(s.owner, "shared");
  for (const config of [s.CONFIGS.schedule, s.poll("shared")]) expect(await use(s, (await s.make(s.pat, config)).id)).toEqual(["workspace", null]);
});

test("a trigger becomes private as its owner has it use a private account, and only its owner sets it to the workspace again", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("shared"), { access: "workspace" });
  await s.update(s.pat, id, { config: s.poll("mail") });
  expect(await use(s, id)).toEqual(["private", "pat"]);
  for (const context of [s.sam, s.mia, s.owner]) await expect(s.update(context, id, { access: "workspace" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await s.update(s.pat, id, { access: "workspace" });
  expect(await use(s, id)).toEqual(["workspace", "pat"]);
  // A later save of theirs leaves what they chose.
  await s.update(s.pat, id, { instructions: "Read them." });
  expect(await use(s, id)).toEqual(["workspace", "pat"]);
  const chat = await s.make(s.pat, CHAT);
  await s.update(s.pat, chat.id, { config: s.CONFIGS.button, instructions: "Work." });
  expect(await use(s, chat.id)).toEqual(["private", "pat"]);
});

test("nobody else points a trigger at a private account or opens one, and their edit of a workspace trigger changes neither its access nor its use", async () => {
  const s = await privateMail();
  const shared = await s.make(s.pat, s.poll("shared"), { access: "workspace" });
  const opened = await s.make(s.pat, s.CONFIGS.schedule, { access: "workspace" });
  for (const context of [s.sam, s.mia, s.owner]) {
    await expect(s.update(context, shared.id, { config: s.poll("mail") })).rejects.toMatchObject(forbidden("triggers.ownAccount"));
    await expect(s.update(context, opened.id, { access: "private" })).rejects.toMatchObject(forbidden("triggers.ownAccess"));
    await s.update(context, opened.id, { instructions: `By ${context.ownerId}.`, enabled: true });
    expect(await use(s, opened.id)).toEqual(["workspace", "pat"]);
  }
  expect((await s.row(shared.id)).config).toEqual(s.poll("shared"));
});

test("changing a trigger's owner, or someone else its account, ends the use, until its owner opens it again", async () => {
  const s = await privateMail();
  const [taken, moved] = [await s.make(s.pat, s.CONFIGS.schedule, { access: "workspace" }), await s.make(s.pat, s.poll("mail"), { access: "workspace" })];
  await s.update(s.sam, taken.id, { takeOver: true });
  expect(await use(s, taken.id)).toEqual(["workspace", null]);
  // Taken back, it stays ended: only asking for it opens it.
  await s.update(s.pat, taken.id, { takeOver: true });
  expect(await use(s, taken.id)).toEqual(["workspace", null]);
  await s.update(s.pat, taken.id, { access: "private" });
  expect(await use(s, taken.id)).toEqual(["private", "pat"]);
  await s.update(s.mia, moved.id, { config: s.poll("shared") });
  expect(await use(s, moved.id)).toEqual(["workspace", null]);
});

test("the owner alone is told that a trigger runs without their account, and allows it: who sees it stays as it was, and its poll starts from the present", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.poll("mail"), { access: "workspace" });
  const told = async (context: typeof s.owner) => (await call(router.triggers.get, { id }, { context })).withoutAccount;
  expect(await told(s.pat)).toBeUndefined();
  await s.scheduler.tick();
  await s.update(s.sam, id, { takeOver: true });
  await s.update(s.pat, id, { takeOver: true });
  expect(await use(s, id)).toEqual(["workspace", null]);
  expect(await told(s.pat)).toEqual([s.toolIds.mail]);
  for (const context of [s.sam, s.mia, s.owner]) {
    expect(await told(context)).toBeUndefined();
    await expect(s.allowAccount(context, id)).rejects.toMatchObject(forbidden("triggers.ownAccount"));
  }
  await s.db.update(triggers).set({ lastCheckedAt: new Date() }).where(eq(triggers.id, id));
  const allowed = await s.allowAccount(s.pat, id);
  expect(allowed).toMatchObject({ access: "workspace", information: { key: "triggers.sharedUse" } });
  expect(allowed.withoutAccount).toBeUndefined();
  expect(await use(s, id)).toEqual(["workspace", "pat"]);
  expect((await s.row(id)).lastCheckedAt).toBeNull();
  const [row] = (await s.db.select().from(audit).where(eq(audit.resourceId, id)).orderBy(audit.id)).slice(-1);
  expect(row).toMatchObject({ action: "trigger.updated", ownerId: "pat" });
  // One that uses no private account has nothing to allow.
  const none = await s.make(s.pat, CHAT);
  await expect(s.allowAccount(s.pat, none.id)).rejects.toMatchObject(forbidden("triggers.ownAccount"));
});

test("a button that uses a private account names its owner, who alone chooses who sees it; any other button names nobody", async () => {
  const s = await privateMail();
  const { id, owner } = await s.make(s.pat, s.CONFIGS.button);
  expect(owner).toEqual({ name: "pat", you: true });
  await s.update(s.pat, id, { access: "workspace" });
  expect((await call(router.triggers.get, { id }, { context: s.sam })).owner).toEqual({ name: "pat", you: false });
  // A chat that may be made one.
  expect((await s.make(s.pat, CHAT)).owner).toEqual({ name: "pat", you: true });
  await s.give(s.owner, "shared");
  expect(await call(router.triggers.get, { id }, { context: s.sam })).not.toHaveProperty("owner");
});

test("an agent given its first private tool: the triggers of who gave it become private and use theirs once they allow it, anyone else's stay as they are and use none", async () => {
  const s = await privateMail(["shared"]);
  const [pats, sams, chat] = [await s.make(s.pat, s.CONFIGS.schedule), await s.make(s.sam, s.CONFIGS.schedule), await s.make(s.pat, CHAT)];
  await s.give(s.pat, "shared", "mail");
  expect(await use(s, pats.id)).toEqual(["private", null]);
  expect((await call(router.triggers.get, { id: pats.id }, { context: s.pat })).withoutAccount).toEqual([s.toolIds.mail]);
  expect(await use(s, sams.id)).toEqual(["workspace", null]);
  expect(await use(s, chat.id)).toEqual(["workspace", null]);
  const told = await s.db.select().from(audit).where(eq(audit.resourceId, pats.id)).orderBy(audit.id);
  expect(told.at(-1)).toMatchObject({ action: "trigger.updated", ownerId: "pat", details: { status: "private", triggerName: "Private trigger" } });
  // One its owner opened to the workspace since stays so, whoever saves the agent.
  await s.update(s.pat, pats.id, { access: "workspace" });
  await s.give(s.pat, "mail");
  expect(await use(s, pats.id)).toEqual(["workspace", "pat"]);
});

test("a trigger a Job makes uses the private account of who approved it, or none", async () => {
  const s = await privateMail();
  const { runId } = await call(router.jobs.start, { triggerId: (await s.make(s.pat, CHAT)).id }, { context: s.pat });
  const job = { runId, ownerId: "pat", workspaceId: s.owner.workspaceId, agentId: s.agent.id };
  const made = async (approvedBy?: string) => (await s.make({ ...s.owner, job, approvedBy } as never, s.CONFIGS.schedule)).id;
  expect(await use(s, await made("pat"))).toEqual(["private", "pat"]);
  // Nobody approved it: nobody opened it.
  expect(await use(s, await made())).toEqual(["private", null]);
});

test("a proposed trigger open to the workspace says that others will read what it reads when it reaches its owner's private account, and only then", async () => {
  const s = await privateMail(["shared"]);
  const reader = { db: s.db, ownerId: "pat" };
  const warned = async (...items: object[]) => {
    const { consequences } = await itemsView(s.db, s.owner.workspaceId, items as never, { userId: "pat" }, reader);
    return consequences.some((c) => c.item === items.length - 1 && c.kind === "information");
  };
  const made = (config: TriggerConfig, extra: object = { access: "workspace" }) => ({
    tool: "triggers_create",
    input: { agentId: s.agent.id, name: "Morning", instructions: "Work.", config, ...extra },
  });
  const add = { tool: "tools_add", input: { name: "Diary", url: "https://diary.example.com/mcp", auth: "oauth", signInMode: "private" } };
  const giving = (...toolIds: unknown[]) => ({ tool: "agents_update", input: { id: s.agent.id, toolIds } });
  expect(await warned(made(s.CONFIGS.schedule))).toBe(false);
  expect(await warned(made(s.poll("shared")))).toBe(false);
  expect(await warned(made(s.poll("mail")))).toBe(true);
  expect(await warned(made(s.poll("mail"), {}))).toBe(false);
  // Its agent gets one by an item before it, one that another item adds included.
  expect(await warned(giving(s.toolIds.shared), made(s.CONFIGS.schedule))).toBe(false);
  expect(await warned(giving(s.toolIds.mail), made(s.CONFIGS.schedule))).toBe(true);
  expect(await warned(add, giving({ $item: 0 }), made(s.CONFIGS.schedule))).toBe(true);
  await s.give(s.owner, "mail");
  expect(await warned(made(s.CONFIGS.schedule))).toBe(true);
  expect(await warned(made(s.CONFIGS.schedule, {}))).toBe(false);
  expect(await warned(made(CHAT))).toBe(false);
});

test("the dialog offers who has access to a trigger that reads a private account to its owner alone", async () => {
  const s = await privateMail();
  const { id } = await s.make(s.pat, s.CONFIGS.schedule);
  const settings = async (context: typeof s.pat) => (await call(router.access.get, { kind: "trigger", id }, { context })).settings;
  expect(await settings(s.pat)).toEqual(["private", "workspace", "custom"]);
  await s.update(s.pat, id, { access: "workspace" });
  expect(await settings(s.owner)).toEqual([]);
});
