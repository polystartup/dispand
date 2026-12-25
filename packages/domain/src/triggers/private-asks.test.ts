import { call } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { givePermissions } from "../agents/test-support.ts";
import { questions, runs, stepRuns, tools, triggers } from "../db/schema.ts";
import { storedSentence } from "../messages/index.ts";
import { exposedTools } from "../platform/exposed.ts";
import { router } from "../rpc/router.ts";
import { jobStepOf } from "../runners/test-support.ts";
import { installedToolCaller } from "../tools/cloud.ts";
import { InstalledTools } from "../tools/executor.ts";
import { MINUTE, privateMail } from "./test-support-private.ts";

// The first use of its owner's private account by an agent in a trigger's Job: asked of them once, for the agent and the account, in
// their Inbox, while the Job goes on without the tool and the trigger fires on.

const GOES_ON = /Go on without Mail in this Job/;

/** Pat's schedule on Clerk, which Pat has private, or opened to everyone; and what a Job of it is told as it calls Mail. */
async function asking(access: "private" | "workspace" = "private", holds: ("mail" | "shared")[] = ["mail", "shared"]) {
  const s = await privateMail(holds);
  const { id } = await s.make(s.pat, s.CONFIGS.schedule, { access });
  const sent = vi.spyOn(s.owner.tools, "callAction").mockResolvedValue({ text: "read", isError: false } as never);
  const changed = vi.spyOn(s.owner.engine, "questionChanged");
  const installed = new InstalledTools(s.db, s.owner.secrets, s.owner.tools, (workspaceId) => s.owner.engine.questionChanged(workspaceId));
  const caller = installedToolCaller(s.db, s.owner.secrets, installed);
  const says = async (runId: string, agentId = s.agent.id) => {
    const [mail] = await s.db.select().from(tools).where(eq(tools.id, s.toolIds.mail));
    const called = await installed.call(mail!, { runId, agentId }, "list", {}, { signal: AbortSignal.timeout(5000) });
    return called.ok ? called.result.text : storedSentence(called.error);
  };
  const asked = () => s.db.select().from(questions).where(eq(questions.addresseeId, "pat")).orderBy(questions.createdAt);
  const pending = async () => (await asked()).filter((q) => q.status === "pending");
  const answer = async (decision: "allow" | "deny", by = s.pat) =>
    call(router.questions.answer, { questionId: (await pending())[0]!.id, answer: { kind: "permission", decision } }, { context: by });
  const fire = async () => {
    const job = await s.fire("schedule", id);
    await s.owner.engine.idle();
    return job;
  };
  const status = async (run: { id: string }) => (await s.db.select().from(runs).where(eq(runs.id, run.id)))[0]!.status;
  const end = (run: { id: string }) => s.db.update(runs).set({ status: "succeeded", finishedAt: s.time.now() }).where(eq(runs.id, run.id));
  return { ...s, id, sent, changed, caller, says, asked, pending, answer, fire, status, end };
}

test.each(["private", "workspace"] as const)(
  "a %s trigger's Job asks its owner once for the agent and the account, and goes on without the tool; the trigger fires on, and later Jobs use what they allow",
  async (access) => {
    const s = await asking(access);
    const job = await s.fire();
    expect(await s.says(job.id)).toMatch(GOES_ON);
    expect(s.changed).toHaveBeenCalledTimes(1);
    expect(await s.says(job.id)).toMatch(GOES_ON);
    const [q, ...more] = await s.asked();
    expect([q!.runId, q!.status, q!.stepRunId, q!.sessionId, more]).toEqual([job.id, "pending", null, null, []]);
    expect(q!.about).toMatchObject({ tool: "Mail", note: { key: "questions.ownAccountLater" } });
    // In Pat's Inbox alone; nothing waits for it, not even as the Job fails.
    expect((await call(router.questions.list, { status: "pending" }, { context: s.pat })).map((x) => x.id)).toEqual([q!.id]);
    expect(await call(router.questions.count, undefined, { context: s.pat })).toEqual({ count: 1 });
    for (const context of [s.sam, s.mia, s.owner]) expect(await call(router.questions.list, { status: "all" }, { context })).toEqual([]);
    expect(await s.status(job)).toBe("running");
    if (access === "workspace")
      for (const context of [s.sam, s.mia]) {
        expect((await call(router.runs.get, { runId: job.id }, { context })).questions).toEqual([]);
        expect((await call(router.jobs.get, { id: job.id }, { context })).questions).toEqual([]);
      }
    expect((await call(router.runs.get, { runId: job.id }, { context: s.pat })).questions).toHaveLength(1);
    await s.owner.engine.stopRun(job.id);
    expect((await s.asked())[0]!.status).toBe("pending");

    const next = await s.fire();
    expect(next).toMatchObject({ status: "running" });
    expect(await s.says(next.id)).toMatch(GOES_ON);
    expect(await s.asked()).toHaveLength(1);
    expect(s.sent).not.toHaveBeenCalled();
    await s.answer("allow");
    await s.end(next);
    expect(await s.says((await s.fire()).id)).toBe("read");
    expect(await s.asked()).toHaveLength(1);
    expect((await call(router.tools.allowedAgents, { id: s.toolIds.mail }, { context: s.pat })).map((a) => a.id)).toEqual([s.agent.id]);
  },
);

test("what asks for a private account names the tool without the (private) of its own name", async () => {
  const s = await asking();
  await s.db.update(tools).set({ name: "Mail (private)" }).where(eq(tools.id, s.toolIds.mail));
  await s.says((await s.fire()).id);
  const [q] = await s.asked();
  expect(q!.about).toMatchObject({ tool: "Mail", note: { values: { name: "Mail" } } });
  expect(JSON.stringify([q!.payload, q!.about])).not.toContain("(private)");
});

test("a session of a trigger's Job calls the tool without asking, whatever the agent's settings, so that nothing of it waits", async () => {
  const s = await asking();
  const job = await s.fire();
  const { sessionId } = await jobStepOf(s.db, job.id);
  const specs = async () => (await s.caller.specs(sessionId!)).filter((x) => x.label.startsWith("Mail")).map((x) => x.ask);
  const exposed = async () =>
    (await exposedTools(s.db, { runId: job.id, workspaceId: s.owner.workspaceId, agentId: s.agent.id })).filter((x) => x.tool === "Mail").map((x) => x.ask);
  await givePermissions(s.db, s.agent.id, s.toolIds.mail, { unasked: [], denied: [], chosen: true });
  expect([await specs(), await exposed()]).toEqual([[false], [false]]);
  // Steered, every other action asks, but this one still only says to go on.
  await s.db.update(runs).set({ steeredAt: new Date() });
  expect([await specs(), await exposed()]).toEqual([[false], [false]]);
  const key = (await s.caller.specs(sessionId!)).find((x) => x.label.startsWith("Mail"))!.key;
  expect((await s.caller.call(sessionId!, key, {}, AbortSignal.timeout(5000), false)).text).toMatch(GOES_ON);
  // Allowed, the agent's own settings say whether the action asks.
  await s.answer("allow");
  expect([await specs(), await exposed()]).toEqual([[undefined], [true]]);
  // Pat disconnected it: a call says so, and nobody waits either.
  await call(router.tools.disconnectMine, { id: s.toolIds.mail }, { context: s.pat });
  expect(await exposed()).toEqual([false]);
  expect(await s.says(job.id)).toMatch(/this work isn't one/);
});

test.each(["by itself", "with a skill package"])(
  "another private tool someone else gives the agent %s ends nothing, nor does a change of its words; the trigger runs without it, asking nothing, until its owner allows the trigger, then it is asked for once",
  async (how) => {
    const s = await asking("workspace");
    await s.says((await s.fire()).id);
    await s.answer("allow");
    // Another tool of private accounts, given by Sam: another pair.
    const { id: diary } = await call(
      router.tools.create,
      { name: "Diary", url: "https://diary.example.com/mcp", transport: "streamable-http", headers: {}, auth: "oauth", signInMode: "private" },
      { context: s.owner },
    );
    const [mail] = await s.db.select().from(tools).where(eq(tools.id, s.toolIds.mail));
    await s.db.update(tools).set({ actions: mail!.actions }).where(eq(tools.id, diary));
    const { signInOwn } = await import("../tools/test-support-own.ts");
    await signInOwn(s.owner, diary, "pat");
    const words = { name: "diary", description: "Diary", instructions: "Read it.", requiredToolIds: [diary] };
    const { packageId: skill } = await call(router.skills.create, words, { context: s.owner });
    const given = how === "by itself" ? { toolIds: [s.toolIds.mail, diary] } : { toolIds: [s.toolIds.mail], skillPackageIds: [skill] };
    await call(router.agents.update, { ...s.clerk, id: s.agent.id, ...given, systemPrompt: "By Sam." }, { context: s.sam });
    expect(await s.row(s.id)).toMatchObject({ access: "workspace", privateOpenedBy: "pat", enabled: true });
    await s.db.update(runs).set({ status: "succeeded" });
    const job = await s.fire();
    expect(await s.says(job.id)).toBe("read");
    const installed = new InstalledTools(s.db, s.owner.secrets, s.owner.tools);
    const [row] = await s.db.select().from(tools).where(eq(tools.id, diary));
    const refused = async () => {
      const called = await installed.call(row!, { runId: job.id, agentId: s.agent.id }, "list", {}, { signal: AbortSignal.timeout(5000) });
      return called.ok ? undefined : storedSentence(called.error);
    };
    // Pat's first sign-in there, but the trigger was opened for Mail alone.
    expect(await refused()).toMatch(/this work isn't one/);
    expect(await s.pending()).toEqual([]);
    expect((await call(router.triggers.get, { id: s.id }, { context: s.pat })).withoutAccount).toEqual([diary]);
    await call(router.triggers.allowAccount, { id: s.id }, { context: s.pat });
    for (let i = 0; i < 2; i++) expect(await refused()).toMatch(/Go on without Diary in this Job/);
    expect((await s.pending()).map((q) => q.about!.tool)).toEqual(["Diary"]);
    await s.db.update(runs).set({ status: "succeeded" });
    expect(await s.fire()).toBeDefined();
  },
);

test("a Job that waits for its own question goes on once that is answered, the one asked apart still open", async () => {
  const s = await asking();
  const job = await s.fire();
  await s.says(job.id);
  const { sessionId } = await jobStepOf(s.db, job.id);
  const payload = { kind: "permission" as const, toolName: "Bash", input: { command: "ls" }, canAlwaysAllow: false };
  await s.owner.engine.onHarnessEvent(sessionId!, { type: "question", questionId: "rq_1", payload }, { runnerId: `runner_${s.harnessId}`, seq: 1 });
  expect(await s.status(job)).toBe("waiting");
  const own = (await s.pending()).find((q) => q.sessionId !== null)!;
  await call(router.questions.answer, { questionId: own.id, answer: { kind: "permission", decision: "allow" } }, { context: s.pat });
  expect(await s.pending()).toHaveLength(1);
  expect(await s.status(job)).toBe("running");
});

test("said no, no Job of a trigger asks again; in a chat the owner may still allow it", async () => {
  const s = await asking();
  const job = await s.fire();
  await s.says(job.id);
  await s.answer("deny");
  expect(await s.says(job.id)).toMatch(GOES_ON);
  await s.end(job);
  expect(await s.says((await s.fire()).id)).toMatch(GOES_ON);
  expect(await s.asked()).toHaveLength(1);
  expect(await call(router.tools.allowedAgents, { id: s.toolIds.mail }, { context: s.pat })).toEqual([]);
  // In a chat, the call waits for Pat's answer as ever.
  const { runId } = await call(router.jobs.start, { triggerId: (await s.make(s.pat, { kind: "manual", placement: "chat" })).id }, { context: s.pat });
  expect(await s.says(runId)).toMatch(/this agent asks them before its next call/);
  expect(await s.asked()).toHaveLength(1);
});

test("a question asked apart ends with its account or its agent, and only its person's answer counts", async () => {
  const s = await asking("workspace");
  await s.says((await s.fire()).id);
  await expect(s.answer("allow", s.mia)).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Removed while they are asked: that question goes too, and the next call asks anew.
  const [first] = await s.pending();
  await call(router.tools.removeAllowedAgent, { id: s.toolIds.mail, agentId: s.agent.id }, { context: s.pat });
  expect(await s.pending()).toEqual([]);
  await s.says(first!.runId!);
  expect(await s.pending()).toHaveLength(1);
  await call(router.tools.disconnectMine, { id: s.toolIds.mail }, { context: s.pat });
  expect((await s.asked()).map((q) => q.status)).toEqual(["expired", "expired"]);
  await s.signIn("pat");
  await call(router.triggers.allowAccount, { id: s.id }, { context: s.pat });
  await s.db.update(runs).set({ status: "succeeded" });
  await s.says((await s.fire()).id);
  await s.db.update(runs).set({ status: "succeeded" });
  await call(router.triggers.delete, { id: s.id }, { context: s.pat });
  expect(await s.pending()).toHaveLength(1);
  await call(router.agents.delete, { id: s.agent.id }, { context: s.owner });
  expect((await s.asked()).map((q) => q.status)).toEqual(["expired", "expired", "expired"]);
});

test("an agent its owner removed from the account: its polls record nothing, say why, and start from the present once they allow it again", async () => {
  const s = await asking();
  const poll = await s.make(s.pat, s.poll("mail"));
  const tick = async () => {
    s.time.add(6 * MINUTE);
    await s.scheduler.tick();
  };
  s.mailbox.push({ id: "m1" });
  await tick();
  s.mailbox.push({ id: "m2" });
  await tick();
  expect(await s.itemsOf(poll.id)).toEqual({ m1: "baseline", m2: "started" });
  const job = await s.fire();
  await s.says(job.id);
  await s.answer("allow");
  const remove = () => call(router.tools.removeAllowedAgent, { id: s.toolIds.mail, agentId: s.agent.id }, { context: s.pat });
  // Removed while its call is under way: what it found is nothing's.
  s.mailbox.push({ id: "m3" });
  s.during.call = remove;
  await tick();
  s.during.call = undefined;
  const calls = s.calls.length;
  await tick();
  expect(s.calls).toHaveLength(calls);
  expect(await s.itemsOf(poll.id)).toEqual({ m1: "baseline", m2: "started" });
  const last = await s.lastPoll(poll.id);
  expect([last!.status, storedSentence(last!.message!)]).toEqual(["skipped", expect.stringMatching(/^This trigger doesn't read Mail now/)]);
  expect(
    (
      await s.db
        .select()
        .from(triggers)
        .where(and(eq(triggers.id, poll.id), eq(triggers.enabled, true)))
    ).length,
  ).toBe(1);
  // The next Job asks Pat once more, for the same pair.
  await s.db.update(runs).set({ status: "succeeded" });
  expect(await s.says((await s.fire()).id)).toMatch(GOES_ON);
  await s.answer("allow");
  await tick();
  expect(await s.itemsOf(poll.id)).toEqual({ m1: "baseline", m2: "started", m3: "baseline" });
  s.mailbox.push({ id: "m4" });
  await s.db.update(stepRuns).set({ status: "succeeded" });
  await s.db.update(runs).set({ status: "succeeded" });
  await tick();
  expect(await s.itemsOf(poll.id)).toMatchObject({ m4: "started" });
});
