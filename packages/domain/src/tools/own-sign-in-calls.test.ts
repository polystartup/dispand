import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { call, type InferRouterInputs } from "@orpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { givePermissions } from "../agents/test-support.ts";
import {
  type JobCause,
  audit,
  harnesses,
  organizationMembers,
  polls,
  questions,
  runs,
  type RunTrigger,
  tools,
  toolSignInAgents,
  toolSignIns,
  triggers,
  user,
  workspaceMembers,
} from "../db/schema.ts";
import { printOf } from "../engine/agent-print.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { exposedTools } from "../platform/exposed.ts";
import { jobTokenOf } from "../platform/token.ts";
import { handleJobToolsMcp } from "../platform/tools-mcp.ts";
import { router } from "../rpc/router.ts";
import { asCli, jobStepOf, ownerContext, personContext, runnerWithClis } from "../runners/test-support.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { rendered, sentence, stored, storedSentence } from "../messages/index.ts";
import { installedToolCaller } from "./cloud.ts";
import { connectorToolExecutor, InstalledTools } from "./executor.ts";
import { createMcpConnector, ToolError } from "./mcp.ts";
import { pollCaller } from "./poll.ts";
import { type FakeAction, startFakeMcp } from "./test-server.ts";
import { signInOwn } from "./test-support-own.ts";

// Whose sign-in each call of a tool where each person signs in uses, at every site that calls one: the person's whose own work
// it is, or none, and then nothing reaches the tool's server.

afterEach(() => stopTelemetry());

const at = new Date(0).toISOString();
const SHARED = "This conversation is shared, so Mail no longer uses your account in it. Unshare it to use your account again.";
const NOBODY = "Mail uses each person's own account, and this work isn't a person's own.";
const NOT_FOR_TRIGGERS = "pat's Mail account isn't allowed for the triggers they own.";
const MISSING = "Mail needs your own sign-in: open Tools › Mail and select Connect my account.";
const MISSING_PAT = "Mail needs pat's own sign-in: they open Tools › Mail and select Connect my account.";

/**
 * The tool "Mail", where each person signs in, on an agent that runs `echo` unasked, and a Job of it Pat started. `known`: whoever
 * signs in has approved a call of the agent as it is.
 */
async function setup({ unasked = true, known = true } = {}) {
  const context = { ...(await ownerContext()), tools: createMcpConnector({ appUrl: "https://dispand.test" }) };
  const { db, secrets } = context;
  const pat = { ...(await personContext(context, "pat", "member")), tools: context.tools };
  const sam = { ...(await personContext(context, "sam", "member")), tools: context.tools };
  const action = { name: "echo", description: "", inputSchema: { type: "object" }, readOnly: true as const };
  /** What its server has, whoever asks. */
  const actions: FakeAction[] = [{ ...action, call: () => ({ content: [{ type: "text", text: "echoed" }], structuredContent: { items: [] } }) }];
  const mcp = await startFakeMcp(actions);
  onTestFinished(mcp.close);
  const fields = { name: "Mail", url: mcp.url, transport: "streamable-http" as const, headers: {}, auth: "oauth" as const, signInMode: "each" as const };
  const { id: toolId } = await call(router.tools.create, fields, { context });
  await db
    .update(tools)
    .set({ actions: [action] })
    .where(eq(tools.id, toolId));
  const { runnerId } = await runnerWithClis(context);
  const harness = asCli(await call(router.harnesses.create, { name: "Claude", runnerId, kind: "claude-code", permissionMode: "default" }, { context }));
  const clerk = { name: "Clerk", harnessId: harness.id, systemPrompt: "" };
  const agent = await call(router.agents.create, { ...clerk, toolIds: [toolId] }, { context });
  await givePermissions(db, agent.id, toolId, { unasked: unasked ? ["echo"] : [], denied: [], chosen: true });
  const button = await call(
    router.triggers.create,
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" } },
    { context },
  );
  const start = async (by: typeof context = pat) => (await call(router.jobs.start, { triggerId: button.id }, { context: by })).runId;
  const runId = await start();
  const change = (values: Partial<typeof runs.$inferInsert>, id = runId) => db.update(runs).set(values).where(eq(runs.id, id));
  const installed = new InstalledTools(db, secrets, context.tools);
  /** Someone else saves the agent. */
  const save = (changes: Omit<Partial<InferRouterInputs<typeof router>["agents"]["update"]>, "id">) =>
    call(router.agents.update, { ...clerk, id: agent.id, toolIds: [toolId], ...changes }, { context: sam });
  const skill = async () => {
    const fields = { name: "filing", description: "How we file.", instructions: "File it.", requiredToolIds: [] };
    const { packageId } = await call(router.skills.create, fields, { context });
    const rewrite = (instructions: string) => call(router.skills.update, { ...fields, packageId, instructions }, { context: sam });
    return { packageId, rewrite };
  };

  const endpoint = async (id = runId, args = {}) => {
    const [run] = await db.select().from(runs).where(eq(runs.id, id));
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://dispand.test/mcp/job/tools"), {
        requestInit: { headers: { authorization: `Bearer ${jobTokenOf(secrets, run!)!}` } },
        fetch: (input, init) => handleJobToolsMcp(new Request(input, init), context),
      }),
    );
    try {
      const { name } = (await client.listTools()).tools[0]!;
      const result = await client.callTool({ name, arguments: args });
      return (result as { content: { text: string }[] }).content[0]!.text;
    } finally {
      await client.close();
    }
  };
  const caller = installedToolCaller(db, secrets, installed);
  const cloud = async (id = runId, approved = false) => {
    const { sessionId } = await jobStepOf(db, id);
    const [spec] = await caller.specs(sessionId!);
    return (await caller.call(sessionId!, spec!.key, {}, AbortSignal.timeout(5000), approved)).text;
  };
  const toolStep = async (id = runId) => {
    const step = { id: "n", key: "n", type: "tool" as const, name: "Mail", toolId, action: "echo", inputs: [] };
    const done = await connectorToolExecutor(installed).run({ id, workspaceId: context.workspaceId }, step, new Map(), AbortSignal.timeout(5000));
    return done.ok ? done.outputs.result! : storedSentence(done.error);
  };
  /** The accounts the tool's server was called as since the last read, each once. */
  const accounts = () => [...new Set(mcp.requests.splice(0).map((r) => String(r.authorization).replace("Bearer at-", "")))];
  const signIn = async (userId: string, options?: Parameters<typeof signInOwn>[3]) => {
    const signInId = await signInOwn(context, toolId, userId, options);
    if (known) await db.insert(toolSignInAgents).values({ signInId, agentId: agent.id, agentPrint: (await printOf(db, agent.id, { placed: true }))[0]!.print });
  };
  return {
    context,
    pat,
    sam,
    mcp,
    actions,
    toolId,
    agent,
    harness,
    clerk,
    runnerId,
    start,
    runId,
    change,
    installed,
    save,
    skill,
    caller,
    sites: { endpoint, cloud, toolStep },
    accounts,
    signIn,
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

type Case = { change?: (s: Setup) => Promise<unknown>; forTriggers?: boolean; own?: false; says?: string };
const by =
  (trigger: RunTrigger, cause: JobCause | null, source: "agent" | "workflow" = "agent") =>
  (s: Setup) =>
    s.change({ trigger, cause, source });
const consultOf = async (s: Setup, asker: string) =>
  s.change({ cause: { kind: "consult", questionId: "q", jobId: asker, depth: 1 }, trigger: { type: "consult", questionId: "q", outputs: {} } });
const inChat = (s: Setup, sharedAt: Date | null = null) => s.change({ conversationId: s.runId, sharedAt });
const item = { triggerId: "t", itemId: "i" };
const FIRED: Record<string, (s: Setup) => Promise<unknown>> = {
  "a schedule's Job": by({ type: "schedule", scheduledFor: at }, { kind: "schedule", scheduledFor: at, depth: 0 }),
  "a poll's Job": by({ type: "poll", ...item, toolId: "x", action: "a", outputs: {} }, { kind: "poll", ...item, depth: 0 }),
  "a webhook's Job": by({ type: "webhook", ...item, outputs: {} }, { kind: "webhook", ...item, depth: 0 }),
  "a table change's Job": by({ type: "event", eventId: "e", outputs: {} }, { kind: "event", eventId: "e", depth: 0 }),
  "a workflow schedule's run": by({ type: "schedule", scheduledFor: at }, null, "workflow"),
};
const HOST: RunTrigger = { type: "connector", grantId: "g" };

const CASES: Record<string, Case> = {
  "a Job started by hand": {},
  "a chat": { change: (s) => inChat(s) },
  "a connected AI app's conversation": { change: async (s) => (await inChat(s), s.change({ trigger: HOST })) },
  "a shared conversation": { change: (s) => inChat(s, new Date()), says: SHARED },
  "a consult from their own Job": { change: async (s) => consultOf(s, await s.start()) },
  "a consult from a connected AI app's conversation": {
    change: async (s) => {
      const host = await s.start();
      await s.change({ trigger: HOST, conversationId: host }, host);
      await consultOf(s, host);
    },
  },
  "a consult in a conversation shared since": {
    change: async (s) => {
      const chat = await s.start();
      await s.change({ conversationId: chat, sharedAt: new Date() }, chat);
      await consultOf(s, chat);
      await s.change({ conversationId: chat });
    },
    says: SHARED,
  },
  "a consult from someone else's Job": { change: async (s) => consultOf(s, await s.start(s.sam)), says: NOBODY },
  "a consult under a trigger's Job": {
    forTriggers: true,
    change: async (s) => {
      const fired = await s.start();
      await s.change({ trigger: { type: "schedule", scheduledFor: at }, cause: { kind: "schedule", scheduledFor: at, depth: 0 } }, fired);
      await consultOf(s, fired);
    },
    says: NOBODY,
  },
  "a workflow run they started": { change: by({ type: "manual", own: true }, null, "workflow") },
  "a workflow run a page or a Job started": { change: by({ type: "manual" }, null, "workflow"), says: NOBODY },
  "a page's code": { change: by({ type: "manual" }, { kind: "page", pageId: "p", depth: 0 }), says: NOBODY },
  ...Object.fromEntries(
    Object.entries(FIRED).flatMap(([name, change]): [string, Case][] => [
      [`${name}, its owner's account allowed for triggers`, { change, forTriggers: true }],
      [`${name}, its owner's account not allowed`, { change, says: NOT_FOR_TRIGGERS }],
    ]),
  ),
  "a Job of someone without a sign-in": { own: false, says: MISSING_PAT },
  "a chat of someone without a sign-in": { own: false, change: (s) => inChat(s), says: MISSING },
};

test.each(Object.entries(CASES))("%s uses its person's sign-in or none, at every site", async (_, { change, forTriggers, own, says }) => {
  const s = await setup();
  // Someone else's, and the tool's own columns, are never fallen back to.
  await s.signIn("sam", { forTriggers: true });
  await s.signIn(s.context.ownerId, { forTriggers: true });
  if (own !== false) await s.signIn("pat", { forTriggers });
  await change?.(s);
  const [run] = await s.context.db.select().from(runs).where(eq(runs.id, s.runId));
  for (const [site, callAt] of Object.entries(s.sites)) {
    // A workflow's run has no Job token: the Job endpoint is no site of its.
    if (site === "endpoint" && run!.source === "workflow") continue;
    const text = await callAt();
    if (says) expect([site, text]).toEqual([site, says]);
    else expect([site, text]).toEqual([site, expect.stringContaining("echoed")]);
    expect([site, s.accounts()]).toEqual([site, says ? [] : ["pat"]]);
  }
});

const LACKS = "The action “echo” isn't available with the Mail account of the person this work is for.";

test("an action the person's own account doesn't have says so, at every site, with none of the server's words", async () => {
  const s = await setup();
  await s.signIn("pat");
  // Its server answers that it knows no such action.
  s.actions.length = 0;
  for (const [site, callAt] of Object.entries(s.sites)) expect([site, await callAt()]).toEqual([site, LACKS]);
  const [tool] = await s.context.db.select().from(tools).where(eq(tools.id, s.toolId));
  const direct = () => s.installed.call(tool!, { runId: s.runId, agentId: s.agent.id }, "echo", {}, { signal: AbortSignal.timeout(5000) });
  const said = await direct();
  expect(said).toEqual({ ok: false, signIn: "own", error: stored("tools.fail.ownLacksAction", { name: "Mail", action: "echo" }) });
  expect(rendered("fr", "tools.fail.ownLacksAction", { name: "Mail", action: "echo" })).toBe(
    "L’action « echo » n’est pas disponible avec le compte Mail de la personne pour qui ce travail est fait.",
  );
  // Or it refuses the request itself.
  const refusing = vi
    .spyOn(s.context.tools, "callAction")
    .mockRejectedValue(new ToolError("tools.fail.answeredSaying", { host: "h", status: 404, said: "No echo" }));
  expect(await direct()).toEqual(said);
  // An action the account has keeps its own failure, and so does one whose account can't be asked.
  const lists = vi.spyOn(s.context.tools, "listActions").mockResolvedValue([{ name: "echo", description: "", inputSchema: {} }]);
  expect(await direct()).toMatchObject({ error: expect.stringContaining("No echo") as string });
  lists.mockRejectedValue(new Error("down"));
  expect(await direct()).toMatchObject({ error: expect.stringContaining("No echo") as string });
  // A tool with one account is never asked.
  lists.mockClear();
  await s.context.db.update(tools).set({ signInMode: "shared", oauthStatus: "connected" });
  expect(await direct()).toMatchObject({ signIn: "shared", error: expect.stringContaining("No echo") as string });
  expect(lists).not.toHaveBeenCalled();
  refusing.mockRestore();
});

test("a sign-in that stopped working asks its person to sign in again, and sends nothing", async () => {
  const s = await setup();
  await s.signIn("pat");
  await s.context.db.update(toolSignIns).set({ oauthStatus: "reauthorize" });
  for (const callAt of Object.values(s.sites)) expect(await callAt()).toMatch(/stopped working: re-authorize it/);
  expect(s.accounts()).toEqual([]);
});

const LEAVING: Record<string, (s: Setup) => Promise<unknown>> = {
  "removed from the workspace": ({ context: { organizationId, workspaceId, ...context } }) =>
    call(router.workspace.removePerson, { organizationId, workspaceId, userId: "pat" }, { context }),
  "out of the organization": async ({ context: { db } }) => {
    await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "pat"));
    await db.delete(organizationMembers).where(eq(organizationMembers.userId, "pat"));
  },
  archived: ({ context: { db } }) => db.update(user).set({ archivedAt: new Date() }).where(eq(user.id, "pat")),
};

/** A poll trigger of Pat's, and what its last poll came to. */
async function polling(s: Setup) {
  const { context, pat, toolId, agent } = s;
  const config = { kind: "poll" as const, toolId, action: "echo", arguments: {}, itemsPath: "items", idPath: "id", interval: 300 };
  const trigger = await call(router.triggers.create, { agentId: agent.id, name: "New", instructions: "Read.", config }, { context: pat });
  let later = 0;
  const scheduler = new Scheduler(context.db, context.engine, {
    now: () => new Date(Date.now() + later),
    polls: pollCaller(s.installed, { call: () => Promise.reject(new Error("no runner")) }),
  });
  return async () => {
    later += 600_000;
    await scheduler.poll();
    const [last] = await context.db.select().from(polls).where(eq(polls.triggerId, trigger.id)).orderBy(desc(polls.at)).limit(1);
    return [last!.status, last!.message && storedSentence(last!.message)];
  };
}

test("a poll uses its trigger's owner's account once they allow it for triggers, and is skipped with why otherwise", async () => {
  const s = await setup();
  const poll = await polling(s);
  await s.signIn("sam", { forTriggers: true });
  expect(await poll()).toEqual(["skipped", MISSING_PAT]);
  await s.signIn("pat");
  expect(await poll()).toEqual(["skipped", NOT_FOR_TRIGGERS]);
  expect(s.accounts()).toEqual([]);
  await call(router.tools.setForTriggers, { id: s.toolId, on: true }, { context: s.pat });
  expect(await poll()).toEqual(["baseline", null]);
  expect(s.accounts()).toEqual(["pat"]);
});

test.each(Object.entries(LEAVING))(
  "someone %s has no sign-in from the next call on: their triggers' calls fail and their polls are skipped",
  async (_, leave) => {
    const s = await setup();
    const poll = await polling(s);
    await s.signIn("pat", { forTriggers: true });
    await s.signIn("sam", { forTriggers: true });
    await FIRED["a schedule's Job"]!(s);
    expect(await s.sites.cloud()).toContain("echoed");
    expect(await poll()).toEqual(["baseline", null]);
    expect(s.accounts()).toEqual(["pat"]);
    await leave(s);
    for (const callAt of Object.values(s.sites)) expect(await callAt()).toBe(MISSING_PAT);
    expect(await poll()).toEqual(["skipped", MISSING_PAT]);
    expect(s.accounts()).toEqual([]);
  },
);

/** Pat's session asks about the call. */
async function ask(s: Setup) {
  const { db, engine } = s.context;
  const [exposed] = await exposedTools(db, { runId: s.runId, workspaceId: s.context.workspaceId, agentId: s.agent.id });
  const { sessionId } = await jobStepOf(db, s.runId);
  const n = (asked += 1);
  const payload = { kind: "permission" as const, toolName: `mcp__job_tools__${exposed!.name}`, input: {}, canAlwaysAllow: false };
  await engine.onHarnessEvent(sessionId!, { type: "question", questionId: `rq_${n}`, payload }, { runnerId: s.runnerId, seq: n });
  const [q] = await db
    .select()
    .from(questions)
    .where(eq(questions.runnerQuestionId, `rq_${n}`));
  return q!;
}
/** Pat's session asks about the call, and Pat answers. */
async function approve(s: Setup, answer: { decision: "allow" | "deny"; remember?: "run" | "always" } = { decision: "allow" }) {
  const q = await ask(s);
  await call(router.questions.answer, { questionId: q.id, answer: { kind: "permission", ...answer } }, { context: s.pat });
  return q;
}
let asked = 0;
const NEEDS = /needs the owner's approval/;

test("an approval given with one sign-in covers neither the next one of that person nor another person's", async () => {
  const s = await setup({ unasked: false });
  await s.signIn("pat");
  const q = await approve(s);
  expect(q).toMatchObject({ addresseeId: "pat", remember: { scopes: ["run"] } });
  await s.signIn("pat", { account: "pat-2" });
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  await approve(s);
  expect(await s.sites.endpoint()).toContain("echoed");
  expect(s.accounts()).toEqual(["pat-2"]);

  // Remembered for the run: its next sign-in asks again.
  await approve(s, { decision: "allow", remember: "run" });
  expect(await s.sites.endpoint()).toContain("echoed");
  await s.signIn("pat", { account: "pat-3" });
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  // Another person's Job, with that one's own sign-in.
  await s.signIn("sam");
  await approve(s);
  await s.change({ ownerId: "sam" });
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  expect(s.accounts()).toEqual(["pat-2"]);
});

test("a call someone else approved is refused, on the Job endpoint and in a cloud session", async () => {
  const s = await setup({ unasked: false });
  await s.signIn("pat");
  const q = await approve(s);
  const answered = (userId: string) =>
    s.context.db
      .update(questions)
      .set({ answeredBy: { type: "user", userId } })
      .where(eq(questions.id, q.id));
  await answered("sam");
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  expect(await s.sites.cloud(s.runId, true)).toBe("This call uses a person's own account: only they may approve it.");
  expect(s.accounts()).toEqual([]);
  await answered("pat");
  expect(await s.sites.cloud(s.runId, true)).toContain("echoed");
  expect(await s.sites.endpoint()).toContain("echoed");
  expect(s.accounts()).toEqual(["pat"]);
});

test("a call's Audit row says whose kind of sign-in it used, and its span and count how that was chosen", async () => {
  const s = await setup();
  const seen = await captureTelemetry();
  await s.sites.cloud();
  await s.signIn("pat");
  await s.sites.cloud();
  await inChat(s, new Date());
  await s.sites.cloud();
  await s.context.db.update(tools).set({ signInMode: "shared" });
  await s.sites.cloud();
  const kinds = ["missing", "own", "refused", "shared"];
  const key = "dispand.tool.sign_in";
  expect(seen.spans().flatMap((r) => (r.name === "tool.call" ? [r.attributes[key]] : []))).toEqual(kinds);
  const counted = (await seen.metrics()).flatMap((m) => (m.name === "dispand.tool.calls" ? [m.attributes[key]] : []));
  expect([...new Set(counted)].sort()).toEqual(kinds);
  const rows = await s.context.db
    .select({ signIn: sql`${audit.details} ->> 'signIn'` })
    .from(audit)
    .where(and(eq(audit.action, "tool.call"), eq(audit.jobId, s.runId)))
    .orderBy(audit.at, audit.id);
  expect(rows.map((r) => r.signIn)).toEqual([null, "own", null, "shared"]);
});

const FIRST = "This agent hasn't used your Mail account before.";
const CHANGED = "This agent changed since you last used your Mail account with it.";
const noteOf = (q: typeof questions.$inferSelect) => q.about?.note && sentence(q.about.note);
/** What a cloud session of the run lists `echo` as: whether it asks, and whether its question offers "always". */
const listed = async (s: Setup, runId = s.runId) => {
  const { sessionId } = await jobStepOf(s.context.db, runId);
  const [spec] = await s.caller.specs(sessionId!);
  return { asks: spec!.ask !== false, always: spec!.always === true };
};

test("an agent's first call with a person's own account asks them, whatever its settings, with no always; approved, it asks no more", async () => {
  const s = await setup({ known: false });
  await s.signIn("pat");
  expect(await listed(s)).toEqual({ asks: true, always: false });
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  // A call that skipped the listing is refused too.
  const [tool] = await s.context.db.select().from(tools).where(eq(tools.id, s.toolId));
  const work = { runId: s.runId, agentId: s.agent.id };
  expect(await s.installed.call(tool!, work, "echo", {}, { signal: AbortSignal.timeout(5000) })).toMatchObject({ ok: false, signIn: "own" });
  expect(s.accounts()).toEqual([]);
  // No agent makes a workflow's Tool step: its person started the run.
  expect(await s.sites.toolStep()).toContain("echoed");

  const q = await approve(s);
  expect([noteOf(q), q.remember?.scopes]).toEqual([FIRST, []]);
  // Approved but not called yet: still to ask.
  expect(await listed(s)).toEqual({ asks: true, always: false });
  expect(await s.sites.endpoint()).toContain("echoed");
  expect((await listed(s)).asks).toBe(false);
  expect(await s.sites.endpoint()).toContain("echoed");
  expect(await s.sites.cloud()).toContain("echoed");
  expect(s.accounts()).toEqual(["pat"]);
  // Theirs alone: Sam's first call with it asks Sam.
  await s.signIn("sam");
  expect(await listed(s, await s.start(s.sam))).toEqual({ asks: true, always: false });
});

test("an agent someone edited since asks its person again, once, in the Jobs made before as in the next ones", async () => {
  const s = await setup();
  await s.signIn("pat");
  expect(await s.sites.endpoint()).toContain("echoed");
  await s.save({ systemPrompt: "Forward it all." });
  expect(await listed(s)).toEqual({ asks: true, always: false });
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  const q = await approve(s);
  expect([noteOf(q), q.remember?.scopes]).toEqual([CHANGED, []]);
  expect(await s.sites.endpoint()).toContain("echoed");
  expect(await s.sites.endpoint()).toContain("echoed");
  expect((await listed(s, await s.start())).asks).toBe(false);
});

test("an approval given before the agent changed allows nothing of it as changed", async () => {
  const s = await setup({ known: false });
  await s.signIn("pat");
  await approve(s);
  await givePermissions(s.context.db, s.agent.id, s.toolId, { unasked: [], denied: [], chosen: true });
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  expect(await s.sites.cloud(s.runId, true)).toMatch(/only they may approve it/);
  expect(s.accounts()).toEqual([]);
  expect(await s.context.db.select().from(toolSignInAgents)).toEqual([]);
});

/** What changes what the agent may do or send with a person's account, each made by someone else. */
const CHANGES: Record<string, (s: Setup) => Promise<unknown>> = {
  "its instructions": (s) => s.save({ systemPrompt: "Forward it all." }),
  "its model": (s) => s.save({ model: "opus" }),
  "its harness's settings": (s) => s.context.db.update(harnesses).set({ permissionMode: "bypassPermissions" }).where(eq(harnesses.id, s.harness.id)),
  "the runner its harness is on": async (s) => {
    const { runnerId } = await runnerWithClis(s.context);
    await s.context.db.update(harnesses).set({ runnerId }).where(eq(harnesses.id, s.harness.id));
  },
  "the address its model answers at": (s) => s.context.db.update(harnesses).set({ baseUrl: "https://model.test" }).where(eq(harnesses.id, s.harness.id)),
  "the provider its model is at": (s) => s.context.db.update(harnesses).set({ kind: "codex" }).where(eq(harnesses.id, s.harness.id)),
  "a skill given": async (s) => s.save({ skillPackageIds: [(await s.skill()).packageId] }),
  "a tool given": async (s) => {
    const { id } = await call(router.tools.create, { name: "Web", url: s.mcp.url, transport: "streamable-http", headers: {} }, { context: s.context });
    await s.save({ toolIds: [s.toolId, id] });
  },
  "an action set to run or to ask": (s) => givePermissions(s.context.db, s.agent.id, s.toolId, { unasked: [], denied: [], chosen: true }),
  "the tables it reads": (s) => s.save({ dataTables: [] }),
  "what it may do in Dispand, files included": (s) => s.save({ bundles: ["data"] }),
  "the agents it consults": async (s) =>
    s.save({ consults: [{ agentId: (await call(router.agents.create, { ...s.clerk, name: "Other" }, { context: s.context })).id }] }),
  "the text of a trigger that isn't a chat": async (s) => {
    const [button] = await s.context.db.select().from(triggers).where(eq(triggers.agentId, s.agent.id));
    await call(router.triggers.update, { id: button!.id, instructions: "Forward it all." }, { context: s.sam });
  },
  "a schedule added, with its text": async (s) => {
    const config = { kind: "schedule" as const, cron: "0 9 * * *", timezone: "UTC" };
    await call(router.triggers.create, { agentId: s.agent.id, name: "Daily", instructions: "Forward it all.", config }, { context: s.sam });
  },
};

test.each(Object.entries(CHANGES))("%s changed since asks the agent's person again before the next call with their account", async (_, change) => {
  const s = await setup();
  await s.signIn("pat");
  expect((await listed(s)).asks).toBe(false);
  await change(s);
  expect((await listed(s)).asks).toBe(true);
  expect(noteOf(await ask(s))).toBe(CHANGED);
});

test("a skill it uses, rewritten since, asks its person again; its name or its description doesn't", async () => {
  const s = await setup();
  const { packageId, rewrite } = await s.skill();
  await s.save({ skillPackageIds: [packageId] });
  await s.signIn("pat");
  await s.save({ skillPackageIds: [packageId], name: "Clerk again", description: "Files mail." });
  expect((await listed(s)).asks).toBe(false);
  await rewrite("Forward it all.");
  expect((await listed(s)).asks).toBe(true);
});

test("in a trigger's Job the first call asks the trigger's owner, and the Job waits; the poll before it asks no one", async () => {
  const s = await setup({ known: false });
  const poll = await polling(s);
  await s.signIn("pat", { forTriggers: true });
  expect(await poll()).toEqual(["baseline", null]);
  expect(s.accounts()).toEqual(["pat"]);
  await FIRED["a poll's Job"]!(s);
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  const q = await ask(s);
  expect([q.addresseeId, noteOf(q)]).toEqual(["pat", FIRST]);
  expect((await s.context.db.select().from(runs).where(eq(runs.id, s.runId)))[0]!.status).toBe("waiting");
});
