import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { forced, settled } from "../db/test-support.ts";
import { agents, toolSignInAgents, toolSignIns, tools, workspaceMembers } from "../db/schema.ts";
import { storedSentence } from "../messages/index.ts";
import { router } from "../rpc/router.ts";
import { onPostgres } from "../runners/test-tags.ts";
import { InstalledTools } from "../tools/executor.ts";
import { keepAnswer } from "../tools/sign-in-for.ts";
import { MINUTE, privateMail } from "./test-support-private.ts";

// A trigger's use of a private account is checked as it is used, against the sign-in it was opened for, whatever its agent held when that
// one ended.

const NOBODY = /this work isn't one/;

/** What a trigger's Job is told as it calls Mail, whose server answers "read". */
async function calling() {
  const s = await privateMail();
  vi.spyOn(s.owner.tools, "callAction").mockResolvedValue({ text: "read", isError: false } as never);
  const installed = new InstalledTools(s.db, s.owner.secrets, s.owner.tools);
  const says = async (triggerId: string) => {
    s.time.add(MINUTE);
    await s.scheduler.tick();
    await s.owner.engine.idle();
    const job = (await s.jobsOf(triggerId)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).at(-1)!;
    const [mail] = await s.db.select().from(tools).where(eq(tools.id, s.toolIds.mail));
    const called = await installed.call(mail!, { runId: job.id, agentId: s.agent.id }, "list", {}, { signal: AbortSignal.timeout(5000) });
    return called.ok ? called.result.text : storedSentence(called.error);
  };
  /** As its person's Allow in a chat keeps it (`keepApproved`). */
  const allowAgent = async (userId = "pat") => {
    const [mine] = await s.db
      .select()
      .from(toolSignIns)
      .where(and(eq(toolSignIns.toolId, s.toolIds.mail), eq(toolSignIns.userId, userId)));
    await s.db.transaction((tx) => keepAnswer(tx, mine!.id, s.agent.id, true));
  };
  const disconnect = (context = s.pat) => call(router.tools.disconnectMine, { id: s.toolIds.mail }, { context });
  const allow = (id: string, context = s.pat) => call(router.triggers.allowAccount, { id }, { context });
  const without = async (id: string, context = s.pat) => (await call(router.triggers.get, { id }, { context })).withoutAccount === true;
  return { ...s, says, allowAgent, disconnect, allow, without };
}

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

test("a trigger allowed before its owner connects uses the account they connect first, and no later one", async () => {
  const s = await calling();
  const { id } = await s.make(s.sam, s.CONFIGS.schedule);
  expect(await s.without(id, s.sam)).toBe(false);
  await s.signIn("sam");
  await s.allowAgent("sam");
  expect(await s.says(id)).toBe("read");
  // Allowed again between two accounts, it uses the next one.
  await s.disconnect(s.sam);
  expect(await s.without(id, s.sam)).toBe(true);
  await s.allow(id, s.sam);
  await s.signIn("sam");
  await s.allowAgent("sam");
  expect(await s.says(id)).toBe("read");
  await s.signIn("sam");
  await s.allowAgent("sam");
  expect(await s.says(id)).toMatch(NOBODY);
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
