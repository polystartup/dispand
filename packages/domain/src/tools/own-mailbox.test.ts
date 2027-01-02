import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { tools, toolSignInAgents, toolSignIns, workspaceMembers } from "../db/schema.ts";
import { router } from "../rpc/router.ts";
import { asCli, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { MAIL_SCHEME } from "./mail/address.ts";
import { ToolError, type ToolConnector, type ToolTarget } from "./mcp.ts";
import { connectionTarget, find } from "./store.ts";

// A tool of private mailboxes: the workspace's one IMAP tool holds no mailbox, and each person's own address and app password are on their
// sign-in, sealed for them, used for their own work alone.

const FASTMAIL = "mail+imap://imap.fastmail.com:993?smtp=smtp.fastmail.com:465";
// Invented app passwords, each person's own.
const OWNER_CODE = "owner-app-pass";
const PAT_CODE = "pat-app-pass";
const TEAM_CODE = "team-app-pass";
const AGAIN_CODE = "again";
const SECOND_CODE = "second";
const ANY_CODE = "p";
/** The one the fake server refuses. */
const REFUSED_CODE = "wrong";

/** The owner's workspace, Pat a member, and a mail server that answers any app password but `REFUSED_CODE`, recording each sign-in. */
async function setup() {
  const signIns: ToolTarget[] = [];
  /** Run during a sign-in, before anything is saved. */
  const during: (() => Promise<unknown>)[] = [];
  const connector = {
    listActions: async (target: ToolTarget) => {
      signIns.push(target);
      for (const step of during.splice(0)) await step();
      if (target.headers.password === REFUSED_CODE) throw new ToolError("tools.fail.listFailed");
      return [
        { name: "search_messages", description: "Search messages", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
        // An install that sends no mail leaves it out.
        { name: "send_message", description: "Send a message", inputSchema: { type: "object" }, leftOut: true },
      ];
    },
  } as unknown as ToolConnector;
  const owner = { ...(await ownerContext()), tools: connector };
  const pat = { ...(await personContext(owner, "pat", "member")), tools: connector };
  return { owner, pat, signIns, during };
}

/** Adds the workspace's tool of private mailboxes, with the owner's own. */
async function install(owner: Awaited<ReturnType<typeof setup>>["owner"], password = OWNER_CODE) {
  const made = await call(
    router.tools.installFromCatalog,
    { catalogId: "imap", settings: { address: "ada@fastmail.com", password }, signInMode: "private" },
    { context: owner },
  );
  if (!("tool" in made)) throw new Error("no tool");
  return made.tool;
}

const own = (s: Awaited<ReturnType<typeof setup>>, toolId: string, userId: string) =>
  s.owner.db
    .select()
    .from(toolSignIns)
    .where(and(eq(toolSignIns.toolId, toolId), eq(toolSignIns.userId, userId)))
    .then(([row]) => row);

/** The address and sign-in a call of the tool with `userId`'s own sign-in reaches. */
async function reached(s: Awaited<ReturnType<typeof setup>>, toolId: string, userId: string) {
  const tool = await find(s.owner.db, s.owner.workspaceId, toolId);
  const mine = await own(s, toolId, userId);
  const { url, headers, publicOnly } = await connectionTarget(s.owner.db, s.owner.secrets, { tool, mine: mine! });
  return { url, user: headers.user, password: headers.password, ...(publicOnly ? { publicOnly } : {}) };
}

test("own mailbox › a manager adds the tool with their own mailbox: the tool holds none, theirs is sealed on their sign-in", async () => {
  const s = await setup();
  const tool = await install(s.owner);
  const [row] = await s.owner.db.select().from(tools).where(eq(tools.id, tool.id));
  expect(row).toMatchObject({ name: "Mail (IMAP)", signInMode: "private", url: MAIL_SCHEME, headersSealed: {}, auth: "none" });
  const mine = await own(s, tool.id, s.owner.ownerId);
  expect(mine).toMatchObject({ oauthStatus: "connected", oauthSealed: null });
  expect(mine!.settingsSealed).not.toContain(OWNER_CODE);
  expect(await reached(s, tool.id, s.owner.ownerId)).toEqual({ url: FASTMAIL, user: "ada@fastmail.com", password: OWNER_CODE });
  // It signed in before anything was saved, and keeps what the mailbox listed.
  expect(s.signIns.map((t) => t.url)).toEqual([FASTMAIL]);
  expect(row!.actions.map((a) => [a.name, a.inputSchema])).toEqual([["search_messages", { type: "object", properties: { query: { type: "string" } } }]]);
  // Stored as any listing: when, and what it left out, so no answer allows an action it didn't list.
  expect(row).toMatchObject({ actionsLeftOut: ["send_message"], actionsError: null });
  expect(row!.refreshedAt).toBeInstanceOf(Date);
  // A manager renames it; its scheme and sign-in stay.
  await call(router.tools.update, { id: tool.id, name: "Our mail", auth: "headers", headers: {} }, { context: s.owner });
  expect((await s.owner.db.select().from(tools).where(eq(tools.id, tool.id)))[0]).toMatchObject({ name: "Our mail", url: MAIL_SCHEME, auth: "none" });
  await expect(call(router.tools.update, { id: tool.id, url: "https://mail.example.com/mcp" }, { context: s.owner })).rejects.toMatchObject({
    data: { key: "tools.privateOauth" },
  });
  await expect(call(router.tools.update, { id: tool.id, auth: "oauth" }, { context: s.owner })).rejects.toMatchObject({
    data: { key: "tools.privateOauth" },
  });
});

test("own mailbox › a manager made a member while the mailbox answers adds no tool", async () => {
  const s = await setup();
  const mia = { ...(await personContext(s.owner, "mia", "manager")), tools: s.pat.tools };
  s.during.push(() => s.owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "mia")));
  await expect(install(mia)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await s.owner.db.select().from(tools).where(eq(tools.workspaceId, s.owner.workspaceId))).toEqual([]);
});

test("own mailbox › a member adds no tool, and connects their own mailbox to the manager's: each call uses its person's", async () => {
  const s = await setup();
  await expect(
    call(
      router.tools.installFromCatalog,
      { catalogId: "imap", settings: { address: "pat@gmx.net", password: ANY_CODE }, signInMode: "private" },
      { context: s.pat },
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  const tool = await install(s.owner);
  await call(router.tools.connectMailbox, { id: tool.id, settings: { address: "pat@gmx.net", password: PAT_CODE } }, { context: s.pat });
  // Pat may not set up tools: their mailbox reaches only public addresses, when saved and at each call; the owner's anywhere.
  expect(s.signIns.at(-1)).toMatchObject({ publicOnly: true });
  expect(await reached(s, tool.id, "pat")).toEqual({
    url: "mail+imap://imap.gmx.net:993?smtp=mail.gmx.net:465",
    user: "pat@gmx.net",
    password: PAT_CODE,
    publicOnly: true,
  });
  expect(await reached(s, tool.id, s.owner.ownerId)).toEqual({ url: FASTMAIL, user: "ada@fastmail.com", password: OWNER_CODE });
  // Read at each connection: as a manager, Pat's mailbox reaches the private network too.
  await s.owner.db.update(workspaceMembers).set({ role: "manager" }).where(eq(workspaceMembers.userId, "pat"));
  expect(await reached(s, tool.id, "pat")).not.toHaveProperty("publicOnly");
});

test("own mailbox › a refused password saves nothing, and a shared mailbox tool takes no one's own", async () => {
  const s = await setup();
  const tool = await install(s.owner);
  await expect(
    call(router.tools.connectMailbox, { id: tool.id, settings: { address: "pat@gmx.net", password: REFUSED_CODE } }, { context: s.pat }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await own(s, tool.id, "pat")).toBeUndefined();
  const shared = await call(
    router.tools.installFromCatalog,
    { catalogId: "imap", name: "Team inbox", settings: { address: "team@fastmail.com", password: TEAM_CODE } },
    { context: s.owner },
  );
  if (!("tool" in shared)) throw new Error("no tool");
  await expect(
    call(router.tools.connectMailbox, { id: shared.tool.id, settings: { address: "pat@gmx.net", password: ANY_CODE } }, { context: s.pat }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const connect = () => call(router.tools.connectMailbox, { id: tool.id, settings: { address: "pat@gmx.net", password: PAT_CODE } }, { context: s.pat });
  // Made Read-only while their server answers: nothing of theirs is saved.
  s.during.push(() => s.owner.db.update(workspaceMembers).set({ role: "reader" }).where(eq(workspaceMembers.userId, "pat")));
  await expect(connect()).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await own(s, tool.id, "pat")).toBeUndefined();
  await s.owner.db.update(workspaceMembers).set({ role: "member" }).where(eq(workspaceMembers.userId, "pat"));
  // The organization's owner, though their workspace row says Read-only, still connects theirs.
  await s.owner.db.update(workspaceMembers).set({ role: "reader" }).where(eq(workspaceMembers.userId, s.owner.ownerId));
  await call(router.tools.connectMailbox, { id: tool.id, settings: { address: "ada@gmx.net", password: AGAIN_CODE } }, { context: s.owner });
  expect(await own(s, tool.id, s.owner.ownerId)).toMatchObject({ oauthStatus: "connected" });
  // Removed from the workspace while their server answers: nothing of theirs is saved.
  s.during.push(() => s.owner.db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "pat")));
  await expect(
    call(router.tools.connectMailbox, { id: tool.id, settings: { address: "pat@gmx.net", password: PAT_CODE } }, { context: s.pat }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await own(s, tool.id, "pat")).toBeUndefined();
});

test("own mailbox › the same address again is the same sign-in, another is another; disconnecting ends it, and it can't be shared", async () => {
  const s = await setup();
  const tool = await install(s.owner);
  const connect = (address: string, password: string) =>
    call(router.tools.connectMailbox, { id: tool.id, settings: { address, password } }, { context: s.pat });
  // An agent Pat allowed on their mailbox.
  const { runnerId } = await runnerWithClis(s.owner);
  const harness = asCli(
    await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context: s.owner }),
  );
  const agent = await call(router.agents.create, { name: "Clerk", harnessId: harness.id, systemPrompt: "", toolIds: [] }, { context: s.owner });
  const allowed = async () =>
    (await s.owner.db.select({ signInId: toolSignInAgents.signInId }).from(toolSignInAgents).where(eq(toolSignInAgents.agentId, agent.id))).map(
      (r) => r.signInId,
    );
  await connect("pat@gmx.net", "first");
  const first = (await own(s, tool.id, "pat"))!.id;
  await s.owner.db.insert(toolSignInAgents).values({ signInId: first, agentId: agent.id });
  await connect("pat@gmx.net", SECOND_CODE);
  expect((await own(s, tool.id, "pat"))!.id).toBe(first);
  // The same mailbox keeps what Pat allowed on it.
  expect(await allowed()).toEqual([first]);
  expect(await reached(s, tool.id, "pat")).toMatchObject({ password: SECOND_CODE });
  // The same address with another user name is another account.
  await call(
    router.tools.connectMailbox,
    {
      id: tool.id,
      settings: {
        address: "pat@gmx.net",
        password: ANY_CODE,
        imapHost: "imap.gmx.net",
        imapPort: "993",
        smtpHost: "mail.gmx.net",
        smtpPort: "465",
        user: "pat-alias",
      },
    },
    { context: s.pat },
  );
  const alias = (await own(s, tool.id, "pat"))!.id;
  expect(alias).not.toBe(first);
  // Another account: nothing Pat allowed on the one before carries over, nor anything a poll was opened for (it names the old id).
  expect(await allowed()).toEqual([]);
  await connect("pat@fastmail.com", "third");
  expect((await own(s, tool.id, "pat"))!.id).not.toBe(alias);
  await expect(call(router.tools.shareMine, { id: tool.id, name: "Pat's mail" }, { context: s.pat })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const chosen = (await own(s, tool.id, "pat"))!;
  await call(router.tools.disconnectMine, { id: tool.id }, { context: s.pat });
  expect(await own(s, tool.id, "pat")).toMatchObject({ oauthStatus: "authorize", settingsSealed: null });
  // A call that chose it before is refused as it connects.
  const row = await find(s.owner.db, s.owner.workspaceId, tool.id);
  await expect(connectionTarget(s.owner.db, s.owner.secrets, { tool: row, mine: chosen })).rejects.toMatchObject({ say: { key: "tools.fail.notConnected" } });
  // The owner's stays.
  expect(await reached(s, tool.id, s.owner.ownerId)).toMatchObject({ user: "ada@fastmail.com" });
});
