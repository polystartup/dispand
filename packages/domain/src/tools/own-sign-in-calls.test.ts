import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { call, ORPCError } from "@orpc/server";
import { desc, eq, sql } from "drizzle-orm";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { givePermissions } from "../agents/test-support.ts";
import { seenPrint } from "../agents/tool-ask.ts";
import {
  agents,
  audit,
  type JobCause,
  organizationMembers,
  pollItems,
  polls,
  questions,
  runners,
  runs,
  type RunTrigger,
  stepRuns,
  tools,
  toolSignInAgents,
  toolSignIns,
  triggers,
  user,
  workspaceMembers,
} from "../db/schema.ts";
import { Scheduler } from "../engine/scheduler.ts";
import { callPlatformTool } from "../platform/call.ts";
import { exposedTools } from "../platform/exposed.ts";
import { jobTokenOf } from "../platform/token.ts";
import { handleJobToolsMcp } from "../platform/tools-mcp.ts";
import { router } from "../rpc/router.ts";
import { connectedOn } from "../triggers/private-use.ts";
import { asCli, jobStepOf, ownerContext, personContext, runnerWithClis, secondWorkspace } from "../runners/test-support.ts";
import { stopTelemetry } from "../telemetry/index.ts";
import { captureTelemetry } from "../telemetry/testing.ts";
import { rendered, sentence, stored, storedSentence } from "../messages/index.ts";
import { installedToolCaller } from "./cloud.ts";
import { connectorToolExecutor, InstalledTools } from "./executor.ts";
import { createMcpConnector, ToolError } from "./mcp.ts";
import { sealState } from "./oauth-store.ts";
import { pollCaller } from "./poll.ts";
import { type FakeAction, startFakeMcp } from "./test-server.ts";
import { signInOwn } from "./test-support-own.ts";

// Whose sign-in each call of a tool of private accounts uses, at every site that calls one: the person's whose own, private work
// it is, or none, and then nothing reaches the tool's server.

afterEach(() => stopTelemetry());

const at = new Date(0).toISOString();
const SHARED = "This conversation is shared, so Mail no longer uses your account in it. Unshare it to use your account again.";
const DURING =
  "This conversation was shared while Mail was being called with your account, so its result isn't given here. The action may have been carried out.";
const NOBODY = "Mail uses each person's own account, only in their own conversations and the triggers they allowed it on, and this work isn't one of them.";
const MISSING = "Mail needs your own sign-in: open Tools › Mail and select Connect my account.";
const MISSING_PAT = "Mail needs pat's own sign-in: they open Tools › Mail and select Connect my account.";

/**
 * The tool "Mail", of private accounts, on an agent that runs `echo` unasked, and a conversation of Pat's with it. `known`: whoever
 * signs in has allowed the agent to use their account.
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
  const fields = { name: "Mail", url: mcp.url, transport: "streamable-http" as const, headers: {}, auth: "oauth" as const, signInMode: "private" as const };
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
    { agentId: agent.id, name: "Go", instructions: "Work.", config: { kind: "manual", placement: "button" }, access: "workspace" },
    { context },
  );
  const start = async (by: typeof context = pat, triggerId = button.id) => {
    const { runId } = await call(router.jobs.start, { triggerId }, { context: by });
    // A chat's own Job, but for its first message.
    await db
      .update(runs)
      .set({ conversationId: runId, def: sql`jsonb_set(${runs.def}, '{trigger,field,type}', '"chat"')` })
      .where(eq(runs.id, runId));
    return runId;
  };
  const runId = await start();
  const change = (values: Partial<typeof runs.$inferInsert>, id = runId) =>
    db
      .update(runs)
      // In no conversation, it is no chat's.
      .set({ ...values, ...(values.conversationId === null ? { def: sql`jsonb_set(${runs.def}, '{trigger,field,type}', '"manual"')` } : {}) })
      .where(eq(runs.id, id));
  const installed = new InstalledTools(db, secrets, context.tools);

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
    return (await caller.call(sessionId!, spec!.key, {}, AbortSignal.timeout(5000), { approved })).text;
  };
  const toolStep = async (id = runId) => {
    const step = { id: "n", key: "n", type: "tool" as const, name: "Mail", toolId, action: "echo", inputs: [] };
    const done = await connectorToolExecutor(installed).run({ id, workspaceId: context.workspaceId }, step, new Map(), AbortSignal.timeout(5000));
    return done.ok ? done.outputs.result! : storedSentence(done.error);
  };
  /** The accounts the tool's server was called as since the last read, each once. */
  const accounts = () => [...new Set(mcp.requests.splice(0).map((r) => String(r.authorization).replace("Bearer at-", "")))];
  const signIn = async (userId: string, account?: string) => {
    const signInId = await signInOwn(context, toolId, userId, account);
    if (known) await db.insert(toolSignInAgents).values({ signInId, agentId: agent.id });
  };
  const tool = async () => (await db.select().from(tools).where(eq(tools.id, toolId)))[0]!;
  return {
    context,
    pat,
    sam,
    mcp,
    actions,
    toolId,
    agent,
    clerk,
    runnerId,
    start,
    runId,
    change,
    installed,
    caller,
    /** Where an agent of the run calls the tool. */
    sites: { endpoint, cloud },
    toolStep,
    accounts,
    signIn,
    tool,
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

type Case = { change?: (s: Setup) => Promise<unknown>; own?: false; says?: string };
const by =
  (trigger: RunTrigger, cause: JobCause | null, source: "agent" | "workflow" = "agent") =>
  (s: Setup) =>
    s.change({ conversationId: null, trigger, cause, source });
/** The run is a consult of `asker`, in `asker`'s conversation. */
const consultOf = async (s: Setup, asker: string, conversationId: string | null = asker) =>
  s.change({ conversationId, cause: { kind: "consult", questionId: "q", jobId: asker, depth: 1 }, trigger: { type: "consult", questionId: "q", outputs: {} } });
const share = (s: Setup, id = s.runId) => s.change({ sharedAt: new Date() }, id);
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
  "a person's own conversation": {},
  "a connected AI app's conversation": { change: (s) => s.change({ trigger: HOST }) },
  "a consult from their own conversation": { change: async (s) => consultOf(s, await s.start()) },
  "a consult from a connected AI app's conversation": {
    change: async (s) => {
      const host = await s.start();
      await s.change({ trigger: HOST }, host);
      await consultOf(s, host);
    },
  },
  "a shared conversation": { change: (s) => share(s), says: SHARED },
  "a consult in a conversation shared since": {
    change: async (s) => {
      const chat = await s.start();
      await consultOf(s, chat);
      await share(s, chat);
    },
    says: SHARED,
  },
  "a consult from someone else's conversation": { change: async (s) => consultOf(s, await s.start(s.sam)), says: NOBODY },
  "a consult under a trigger's Job": {
    change: async (s) => {
      const fired = await s.start();
      await s.change({ conversationId: null, trigger: { type: "schedule", scheduledFor: at }, cause: { kind: "schedule", scheduledFor: at, depth: 0 } }, fired);
      await consultOf(s, fired, null);
    },
    says: NOBODY,
  },
  "a button's Job they started": { change: (s) => s.change({ conversationId: null }), says: NOBODY },
  "a workflow run they started": { change: by({ type: "manual", own: true }, null, "workflow"), says: NOBODY },
  "a workflow run its chat opened": {
    change: (s) => s.change({ source: "workflow", cause: null, trigger: { type: "manual", own: true }, conversationId: s.runId }),
    says: NOBODY,
  },
  "a page's button": { change: by({ type: "manual" }, { kind: "page", pageId: "p", depth: 0 }), says: NOBODY },
  ...Object.fromEntries(Object.entries(FIRED).map(([name, change]): [string, Case] => [name, { change, says: NOBODY }])),
  "a conversation of someone without a sign-in": { own: false, says: MISSING },
  "a consult for someone without a sign-in": { own: false, change: async (s) => consultOf(s, await s.start()), says: MISSING_PAT },
};

test.each(Object.entries(CASES))("%s uses its person's sign-in or none, at every site", async (_, { change, own, says }) => {
  const s = await setup();
  // Someone else's, or a shared account of the same server, is never fallen back to.
  await s.signIn("sam");
  await s.signIn(s.context.ownerId);
  await s.context.db.insert(tools).values({ ...(await s.tool()), id: "tool_shared", name: "Shared", signInMode: "shared", oauthStatus: "connected" });
  if (own !== false) await s.signIn("pat");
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
  // No agent makes a Tool step: whatever its run, it is a workflow's.
  expect(await s.toolStep()).toBe(NOBODY);
  expect(s.accounts()).toEqual([]);
});

const LACKS = "The action “echo” isn't available with the Mail account of the person this work is for.";

test("an action the person's own account doesn't have says so, at every site, with none of the server's words", async () => {
  const s = await setup();
  await s.signIn("pat");
  // Its server answers that it knows no such action.
  s.actions.length = 0;
  for (const [site, callAt] of Object.entries(s.sites)) expect([site, await callAt()]).toEqual([site, LACKS]);
  const tool = await s.tool();
  const direct = () => s.installed.call(tool, { runId: s.runId, agentId: s.agent.id }, "echo", {}, { signal: AbortSignal.timeout(5000) });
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
  // A shared account is never asked.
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

test.each(Object.entries(LEAVING))("someone %s has no sign-in from the next call on", async (_, leave) => {
  const s = await setup();
  await s.signIn("pat");
  await s.signIn("sam");
  for (const callAt of Object.values(s.sites)) expect(await callAt()).toContain("echoed");
  expect(s.accounts()).toEqual(["pat"]);
  await leave(s);
  for (const callAt of Object.values(s.sites)) expect(await callAt()).toBe(MISSING);
  expect(s.accounts()).toEqual([]);
});

test.each(["gives", "fails with"])("a conversation shared while its call is under way gets nothing of what the private account's server %s", async (how) => {
  const s = await setup();
  await s.signIn("pat");
  const callAction = s.context.tools.callAction;
  vi.spyOn(s.context.tools, "callAction").mockImplementation(async (...args) => {
    const result = await callAction(...args);
    await share(s);
    if (how === "fails with") throw new ToolError("tools.fail.answeredSaying", { host: "h", status: 500, said: "Pat's mail" });
    return result;
  });
  for (const [name, callAt] of Object.entries(s.sites)) {
    await s.change({ sharedAt: null });
    expect([name, await callAt()]).toEqual([name, DURING]);
    expect(s.accounts()).toEqual(["pat"]);
  }
});

const ENDED = "The sign-in to this tool ended or changed during the call: nothing more was sent.";
/** What ends the sign-in a call goes with, private or shared, between its choice and what it sends. */
const ENDS: Record<string, (s: Setup) => Promise<unknown>> = {
  disconnected: ({ pat: context, toolId: id }) => call(router.tools.disconnectMine, { id }, { context }),
  "given another address": ({ context, toolId: id }) => call(router.tools.update, { id, url: "https://elsewhere.example.com/mcp" }, { context }),
  "given another transport": ({ context, toolId: id }) => call(router.tools.update, { id, transport: "sse" }, { context }),
  "given another client": ({ context, toolId: id }) =>
    call(router.tools.authorize, { id, client: { clientId: "another" } }, { context }).catch((error: unknown) => expect(error).toBeInstanceOf(ORPCError)),
  removed: async ({ context, toolId: id, agent, clerk }) => {
    await call(router.agents.update, { ...clerk, id: agent.id, toolIds: [] }, { context });
    await call(router.tools.delete, { id }, { context });
  },
};
const MODES = ["private", "shared"] as const;

test.each(Object.entries(ENDS).flatMap(([how, end]) => MODES.map((mode) => [mode, how, end] as const)))(
  "a call with a %s account %s meanwhile fails, and nothing is sent without a token",
  async (mode, _, end) => {
    const s = await setup();
    await s.signIn("pat");
    if (mode === "shared") {
      const state = {
        signIn: "one",
        current: "https://as.test",
        issuers: { "https://as.test": { tokens: { access_token: "at-shared", token_type: "Bearer" } } },
      };
      const signedIn = { ...sealState(s.context.secrets, s.toolId, state), signInMode: mode, oauthStatus: "connected" as const, connectedBy: "pat" };
      await s.context.db.update(tools).set(signedIn).where(eq(tools.id, s.toolId));
    }
    expect(await s.sites.cloud()).toContain("echoed");
    expect(s.accounts()).toEqual([mode === "shared" ? "shared" : "pat"]);
    const callAction = s.context.tools.callAction;
    vi.spyOn(s.context.tools, "callAction").mockImplementation(async (...args) => {
      await end(s);
      // Entering a client asks the server how to sign in, without a token.
      s.accounts();
      return callAction(...args);
    });
    expect(await s.sites.cloud()).toBe(ENDED);
    expect(s.accounts()).toEqual([]);
  },
);

test("a poll of a tool of private accounts reads with its trigger's owner's while the use they opened holds; else it is skipped with why, whoever is connected", async () => {
  const s = await setup();
  const { context, pat, toolId, agent } = s;
  await s.signIn("pat");
  const config = { kind: "poll" as const, toolId, action: "echo", arguments: {}, itemsPath: "items", idPath: "id", interval: 300 };
  const trigger = await call(
    router.triggers.create,
    { agentId: agent.id, name: "New", instructions: "Read.", config, accounts: await connectedOn(context.db, "pat", [toolId]) },
    { context: pat },
  );
  const scheduler = new Scheduler(context.db, context.engine, {
    now: () => new Date(Date.now() + 600_000),
    polls: pollCaller(s.installed, { call: () => Promise.reject(new Error("no runner")) }),
  });
  const due = () =>
    context.db
      .update(triggers)
      .set({ nextFireAt: new Date(0) })
      .where(eq(triggers.id, trigger.id));
  await scheduler.poll();
  const [first] = await context.db.select().from(polls).where(eq(polls.triggerId, trigger.id));
  expect([first!.status, s.accounts()]).toEqual(["baseline", ["pat"]]);
  await context.db.delete(polls);
  // Someone else's now: the use Pat opened ended with it.
  await context.db.update(triggers).set({ ownerId: "sam" }).where(eq(triggers.id, trigger.id));
  await s.signIn("sam");
  await due();
  await scheduler.poll();
  const [last] = await context.db.select().from(polls).where(eq(polls.triggerId, trigger.id)).orderBy(desc(polls.at)).limit(1);
  expect([last!.status, storedSentence(last!.message!)]).toEqual(["skipped", NOBODY]);
  expect(await context.db.select().from(pollItems)).toEqual([]);
  // A caller that went on all the same is refused too.
  const called = await s.installed.call(await s.tool(), { triggerId: trigger.id }, "echo", {}, { signal: AbortSignal.timeout(5000) });
  expect(called).toMatchObject({ ok: false, signIn: "refused" });
  expect(s.accounts()).toEqual([]);
});

/** Pat's session asks about the call. */
async function ask(s: Setup, input: Record<string, unknown> = {}) {
  const { db, engine } = s.context;
  const [exposed] = await exposedTools(db, { runId: s.runId, workspaceId: s.context.workspaceId, agentId: s.agent.id });
  const { sessionId } = await jobStepOf(db, s.runId);
  const n = (asked += 1);
  const payload = { kind: "permission" as const, toolName: `mcp__job_tools__${exposed!.name}`, input, canAlwaysAllow: false };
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
  await s.signIn("pat", "pat-2");
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  await approve(s);
  expect(await s.sites.endpoint()).toContain("echoed");
  expect(s.accounts()).toEqual(["pat-2"]);

  // Remembered for the run: its next sign-in asks again.
  await approve(s, { decision: "allow", remember: "run" });
  expect(await s.sites.endpoint()).toContain("echoed");
  await s.signIn("pat", "pat-3");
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

test("a call's span and count say which kind of sign-in it used, or why none", async () => {
  const s = await setup();
  const seen = await captureTelemetry();
  await s.sites.cloud();
  await s.signIn("pat");
  await s.sites.cloud();
  await share(s);
  await s.sites.cloud();
  await s.context.db.update(tools).set({ signInMode: "shared" });
  await s.sites.cloud();
  const kinds = ["missing", "own", "refused", "shared"];
  const key = "dispand.tool.sign_in";
  expect(seen.spans().flatMap((r) => (r.name === "tool.call" ? [r.attributes[key]] : []))).toEqual(kinds);
  const counted = (await seen.metrics()).flatMap((m) => (m.name === "dispand.tool.calls" ? [m.attributes[key]] : []));
  expect([...new Set(counted)].sort()).toEqual(kinds);
});

const NOTE =
  "You haven't allowed this agent to use your Mail account yet. If you allow this call, it can use the account from now on, in your own conversations.";
const noteOf = (q: typeof questions.$inferSelect) => q.about?.note && sentence(q.about.note);
/** What a cloud session of the run lists `echo` as: whether it asks, and whether its question offers "always". */
const listed = async (s: Setup, runId = s.runId) => {
  const { sessionId } = await jobStepOf(s.context.db, runId);
  const [spec] = await s.caller.specs(sessionId!);
  return { asks: spec!.ask !== false, always: spec!.always === true };
};
const allowed = (s: Setup) => s.context.db.select().from(toolSignInAgents).where(eq(toolSignInAgents.removed, false));

test("an agent's first call with a person's private account asks them, whatever its settings, with no always; approved, it asks no more", async () => {
  const s = await setup({ known: false });
  await s.signIn("pat");
  expect(await listed(s)).toEqual({ asks: true, always: false });
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  // A call that skipped the listing is refused too.
  const work = { runId: s.runId, agentId: s.agent.id };
  expect(await s.installed.call(await s.tool(), work, "echo", {}, { signal: AbortSignal.timeout(5000) })).toMatchObject({ ok: false, signIn: "own" });
  expect(s.accounts()).toEqual([]);

  const q = await approve(s);
  expect([q.addresseeId, noteOf(q), q.remember?.scopes]).toEqual(["pat", NOTE, []]);
  // Approved but not called yet: still to ask.
  expect(await listed(s)).toEqual({ asks: true, always: false });
  expect(await s.sites.endpoint()).toContain("echoed");
  expect((await listed(s)).asks).toBe(false);
  // Nor in the next conversation, nor when it is consulted.
  const next = await s.start();
  expect((await listed(s, next)).asks).toBe(false);
  expect(await s.sites.endpoint(next)).toContain("echoed");
  await consultOf(s, next);
  expect(await s.sites.cloud()).toContain("echoed");
  expect(s.accounts()).toEqual(["pat"]);
  // Theirs alone: Sam's first call with it asks Sam.
  await s.signIn("sam");
  expect(await listed(s, await s.start(s.sam))).toEqual({ asks: true, always: false });
});

test("the card that asks for a private account names the tool without the (private) of its own name", async () => {
  const s = await setup({ known: false });
  await s.context.db.update(tools).set({ name: "Mail (private)" }).where(eq(tools.id, s.toolId));
  await s.signIn("pat");
  const q = await ask(s);
  expect([q.about!.tool, noteOf(q)]).toEqual(["Mail", NOTE]);
});

test("a limit that lets a call run unasked doesn't stand for the first use of a private account, and what it refuses stays refused", async () => {
  const s = await setup({ unasked: false, known: false });
  const { db } = s.context;
  await s.signIn("pat");
  const [echo] = (await s.tool()).actions;
  const inputSchema = { type: "object", properties: { amount: { type: "number" } } };
  await db.update(tools).set({ actions: [{ ...echo!, inputSchema }] });
  const rule = (operator: "atMost" | "atLeast", value: number) => [{ argument: "amount", operator, value }];
  const limits = { runWhen: rule("atMost", 10), neverWhen: rule("atLeast", 100) };
  await call(
    router.agents.setToolLimits,
    { agentId: s.agent.id, toolId: s.toolId, action: "echo", schema: seenPrint(await s.tool(), inputSchema), ...limits },
    { context: s.context },
  );
  const { sessionId } = await jobStepOf(db, s.runId);
  const send = async (amount: number) => {
    const [spec] = await s.caller.specs(sessionId!);
    const { ask } = spec!;
    const { text } = await s.caller.call(sessionId!, spec!.key, { amount }, AbortSignal.timeout(5000));
    return { asks: typeof ask === "function" ? ask({ amount }) : ask, text };
  };
  expect(await send(1)).toEqual({ asks: true, text: expect.stringContaining("asks them before its next call") });
  expect((await send(100)).text).toContain("refused by a limit");
  // Nor on a CLI session: its runner's prompt for a call that fits waits for its person, and the call doesn't run meanwhile.
  expect((await ask(s, { amount: 1 })).status).toBe("pending");
  expect(await s.sites.endpoint(s.runId, { amount: 1 })).toMatch(NEEDS);
  expect(s.accounts()).toEqual([]);
  await approve(s);
  await s.sites.endpoint();
  expect(await send(1)).toEqual({ asks: false, text: expect.stringContaining("echoed") });
});

test("a call its person refused allows the agent nothing", async () => {
  const s = await setup({ known: false });
  await s.signIn("pat");
  await approve(s, { decision: "deny" });
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  expect(await allowed(s)).toEqual([]);
});

test("an agent its person allowed isn't asked about again once a colleague edits it, and each action's Ask still applies", async () => {
  const s = await setup();
  await s.signIn("pat");
  await call(router.agents.update, { ...s.clerk, id: s.agent.id, toolIds: [s.toolId], systemPrompt: "Forward it all." }, { context: s.sam });
  const next = await s.start();
  expect((await listed(s, next)).asks).toBe(false);
  expect(await s.sites.endpoint(next)).toContain("echoed");
  await givePermissions(s.context.db, s.agent.id, s.toolId, { unasked: [], denied: [], chosen: true });
  expect(await s.sites.endpoint(next)).toMatch(NEEDS);
  expect(noteOf(await approve(s))).toBeUndefined();
});

test("a colleague's edit of a shared skill gives an agent Mail, private, its owner's chat asks them before its first call with their account", async () => {
  const s = await setup({ known: false });
  const { db } = s.context;
  await s.signIn("pat");
  const skill = { name: "brief", description: "Brief", instructions: "Read it." };
  const { packageId } = await call(router.skills.create, { ...skill, requiredToolIds: [] }, { context: s.context });
  await call(router.agents.update, { ...s.clerk, id: s.agent.id, toolIds: [], skillPackageIds: [packageId] }, { context: s.context });
  // Pat's own, private.
  await db.update(agents).set({ ownerId: "pat", access: "private" }).where(eq(agents.id, s.agent.id));
  // On Pat's runner: a runner runs only work its registrant may open (`holdsRun`).
  await db.update(runners).set({ ownerId: "pat" }).where(eq(runners.workspaceId, s.context.workspaceId));
  const button = { agentId: s.agent.id, name: "Mine", instructions: "Work.", config: { kind: "manual" as const, placement: "button" as const } };
  const { id: triggerId } = await call(router.triggers.create, button, { context: s.pat });
  const chat = async () => ({ ...s, runId: await s.start(s.pat, triggerId) });
  const { sessionId } = await jobStepOf(db, (await chat()).runId);
  expect(await s.caller.specs(sessionId!)).toEqual([]);

  // Not refused, and it tells Sam nothing of the agent.
  expect(await call(router.skills.update, { ...skill, packageId, requiredToolIds: [s.toolId] }, { context: s.sam })).toEqual({ packageId });
  expect(await db.select().from(toolSignInAgents)).toEqual([]);
  const own = await chat();
  expect(await listed(s, own.runId)).toEqual({ asks: true, always: false });
  expect(await s.sites.endpoint(own.runId)).toMatch(NEEDS);
  expect(s.accounts()).toEqual([]);
  const q = await approve(own);
  expect([q.addresseeId, noteOf(q), q.remember?.scopes]).toEqual(["pat", NOTE, []]);
  expect(await s.sites.endpoint(own.runId)).toContain("echoed");
  expect(s.accounts()).toEqual(["pat"]);
  expect(await allowed(s)).toHaveLength(1);
});

test("an account connected again asks again, whatever its person allowed the last one", async () => {
  const s = await setup({ known: false });
  await s.signIn("pat");
  await approve(s);
  expect(await s.sites.endpoint()).toContain("echoed");
  expect(await allowed(s)).toHaveLength(1);
  await s.signIn("pat", "pat-2");
  expect(await allowed(s)).toEqual([]);
  expect(await listed(s)).toEqual({ asks: true, always: false });
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  expect(noteOf(await approve(s))).toBe(NOTE);
});

test("a conversation keeps that its person's private account was used, by a consult of it too, and tells them alone", async () => {
  const s = await setup({ known: false });
  await s.signIn("pat");
  const told = async (runId: string, context = s.pat) => {
    const read = await call(router.runs.get, { runId }, { context });
    return "privateReads" in read ? read.privateReads?.accounts : undefined;
  };
  const [chat, asker, untouched] = [s.runId, await s.start(), await s.start()];
  // Asked, not used yet.
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  expect(await told(chat)).toEqual([]);
  await approve(s);
  for (let i = 0; i < 2; i++) expect(await s.sites.endpoint()).toContain("echoed");
  expect(await told(chat)).toEqual(["Mail"]);
  const consulted = await s.start();
  await s.change({ conversationId: asker, cause: { kind: "consult", questionId: "q", jobId: asker, depth: 1 } }, consulted);
  expect(await s.sites.endpoint(consulted)).toContain("echoed");
  expect(await told(asker)).toEqual(["Mail"]);
  expect(await told(untouched)).toEqual([]);
  // Once shared too, and to nobody else.
  await share(s);
  expect(await told(chat)).toEqual(["Mail"]);
  expect(await told(chat, s.sam)).toBeUndefined();
});

test("a person lists the agents they allowed on their private account and removes one, which then asks again; nobody else can", async () => {
  const s = await setup({ known: false });
  const { context: owner, pat, sam, toolId: id, agent } = s;
  const mine = (context: typeof pat) => call(router.tools.allowedAgents, { id }, { context });
  const remove = (context: typeof pat) => call(router.tools.removeAllowedAgent, { id, agentId: agent.id }, { context });
  expect(await mine(pat)).toEqual([]);
  await s.signIn("pat");
  await s.signIn("sam");
  await approve(s);
  expect(await s.sites.endpoint()).toContain("echoed");
  expect(await mine(pat)).toEqual([{ id: agent.id, name: "Clerk" }]);

  // A colleague, or a manager, sees and removes none but their own; no Job reads or changes a person's.
  for (const other of [sam, owner]) {
    expect(await mine(other)).toEqual([]);
    await remove(other);
    expect(JSON.stringify(await call(router.tools.get, { id }, { context: other }))).not.toContain(agent.id);
  }
  const job = { runId: s.runId, workspaceId: owner.workspaceId, agentId: agent.id };
  for (const as of [mine, remove]) await expect(as({ ...pat, job } as unknown as typeof pat)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await allowed(s)).toHaveLength(1);

  await remove(pat);
  await remove(pat);
  expect(await mine(pat)).toEqual([]);
  expect(await listed(s)).toEqual({ asks: true, always: false });
  expect(await s.sites.endpoint()).toMatch(NEEDS);
  expect(noteOf(await approve(s))).toBe(NOTE);
  expect(await s.sites.endpoint()).toContain("echoed");
  // The Audit, which managers read, says that they removed one, not which.
  const rows = await owner.db.select().from(audit).where(eq(audit.resourceId, id));
  const removed = rows.filter((r) => r.details.operation === "agent-removed");
  expect(removed.map((r) => [r.ownerId, r.details])).toEqual([["pat", { operation: "agent-removed", userId: "pat" }]]);
  expect(JSON.stringify(removed)).not.toContain(agent.id);
});

test("no one lists or removes allowed agents on another workspace's tool", async () => {
  const s = await setup();
  await s.signIn("pat");
  const { b } = await secondWorkspace(s.context);
  for (const as of [
    () => call(router.tools.allowedAgents, { id: s.toolId }, { context: b }),
    () => call(router.tools.removeAllowedAgent, { id: s.toolId, agentId: s.agent.id }, { context: b }),
  ])
    await expect(as()).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await allowed(s)).toHaveLength(1);
});

const removeAgent = (s: Setup) => call(router.tools.removeAllowedAgent, { id: s.toolId, agentId: s.agent.id }, { context: s.pat });
const allow = (s: Setup, q: { id: string }) =>
  call(router.questions.answer, { questionId: q.id, answer: { kind: "permission", decision: "allow" } }, { context: s.pat });
/** Each site's call, one its person approved. */
const APPROVED: Record<string, (s: Setup) => Promise<string>> = {
  endpoint: (s) => s.sites.endpoint(),
  cloud: (s) => s.sites.cloud(s.runId, true),
};
const REFUSED = /needs the owner's approval|this agent asks them before its next call/;
/** The call is refused at `site`, and nothing of it is kept or sent; approved anew, with the first-use note, it goes. */
async function asksAnew(s: Setup, site: string) {
  expect(await APPROVED[site]!(s)).toMatch(REFUSED);
  expect(await allowed(s)).toEqual([]);
  expect(s.accounts()).toEqual([]);
  expect(await listed(s)).toEqual({ asks: true, always: false });
  expect(noteOf(await approve(s))).toBe(NOTE);
  expect(await APPROVED[site]!(s)).toContain("echoed");
  expect(await allowed(s)).toHaveLength(1);
}

test.each(Object.keys(APPROVED))("an agent removed after its call was approved is refused and asks again, at the %s", async (site) => {
  const s = await setup({ unasked: false });
  await s.signIn("pat");
  expect(noteOf(await approve(s))).toBeUndefined();
  await removeAgent(s);
  await asksAnew(s, site);
});

test.each(Object.keys(APPROVED))("a call approved without the first-use note never stands for it, at the %s", async (site) => {
  const s = await setup({ unasked: false });
  await s.signIn("pat");
  await approve(s);
  // The agent is allowed no more, the approval left as it was.
  await s.context.db.delete(toolSignInAgents);
  await asksAnew(s, site);
});

test.each(Object.keys(APPROVED))("a question still open as its person removes the agent allows nothing once answered, at the %s", async (site) => {
  const s = await setup({ known: false });
  await s.signIn("pat");
  const open = await ask(s);
  expect(noteOf(open)).toBe(NOTE);
  await removeAgent(s);
  await allow(s, open);
  await asksAnew(s, site);
});

test.each(Object.keys(APPROVED))("of two first-use answers, the one not used yet ends as its person removes the agent, at the %s", async (site) => {
  const s = await setup({ known: false });
  await s.signIn("pat");
  const [one, other] = [await ask(s), await ask(s)];
  await allow(s, one);
  await allow(s, other);
  expect(await APPROVED[site]!(s)).toContain("echoed");
  expect(s.accounts()).toEqual(["pat"]);
  await removeAgent(s);
  await asksAnew(s, site);
});

test("removing an agent leaves the questions of other agents, tools and people as they are", async () => {
  const s = await setup({ known: false });
  await s.signIn("pat");
  const q = await ask(s);
  await s.signIn("sam");
  const remove = (id: string, agentId: string, context: typeof s.pat) => call(router.tools.removeAllowedAgent, { id, agentId }, { context });
  await remove(s.toolId, s.agent.id, s.sam);
  await remove(s.toolId, "agent_other", s.pat);
  await allow(s, q);
  expect(await s.sites.endpoint()).toContain("echoed");
});

test("an answer remembered for the run can't stand in for the first-use one", async () => {
  const s = await setup({ unasked: false });
  await s.signIn("pat");
  const q = await ask(s);
  expect(q.remember?.scopes).toEqual(["run"]);
  await removeAgent(s);
  await expect(
    call(router.questions.answer, { questionId: q.id, answer: { kind: "permission", decision: "allow", remember: "run" } }, { context: s.pat }),
  ).rejects.toMatchObject({ data: { key: "questions.answer.cannotRemember" } });
  const [run] = await s.context.db.select().from(runs).where(eq(runs.id, s.runId));
  expect(run!.remembered.allow).toEqual([]);
  await allow(s, q);
  await asksAnew(s, "endpoint");
});

/** What ends what a person allowed, for them alone or for everyone. */
const RENEWS: Record<string, { by: (s: Setup) => Promise<unknown>; everyone?: true; otherAgent?: true }> = {
  "removing the agent": { by: removeAgent },
  "disconnecting it": { by: ENDS.disconnected!, otherAgent: true },
  "sharing it": { by: ({ pat, toolId: id }) => call(router.tools.shareMine, { id, name: "Team mail" }, { context: pat }), otherAgent: true },
  "another address": { by: ENDS["given another address"]!, everyone: true, otherAgent: true },
  "another client": { by: ENDS["given another client"]!, everyone: true, otherAgent: true },
};

test.each(Object.entries(RENEWS))(
  "%s has the live CLI chats that use the account start a new session, and no other",
  async (_, { by: change, everyone, otherAgent }) => {
    const s = await setup();
    const { db } = s.context;
    await s.signIn("pat");
    await s.signIn("sam");
    const chats = {
      mine: s.runId,
      other: await s.start(),
      sams: await s.start(s.sam),
      shared: await s.start(),
      cloud: await s.start(),
      consulted: await s.start(),
    };
    const other = await call(router.agents.create, { ...s.clerk, name: "Other", toolIds: [s.toolId] }, { context: s.context });
    await s.change({ agentId: other.id }, chats.other);
    await share(s, chats.shared);
    await db.update(stepRuns).set({ runnerId: "cloud" }).where(eq(stepRuns.runId, chats.cloud));
    await s.change({ conversationId: chats.mine }, chats.consulted);
    /** The chats whose next message starts a new session: theirs began under another version than the conversation's. */
    const renewed = async () => {
      const found = await db
        .select({ id: runs.id, now: runs.shareVersion, began: stepRuns.shareVersion, session: stepRuns.sessionId })
        .from(stepRuns)
        .innerJoin(runs, eq(runs.id, stepRuns.runId));
      return Object.entries(chats).flatMap(([name, id]) => (found.some((r) => r.id === id && r.session && r.now !== r.began) ? [name] : []));
    };
    expect(await renewed()).toEqual([]);
    await change(s);
    expect(await renewed()).toEqual(["mine", ...(otherAgent ? ["other"] : []), ...(everyone ? ["sams"] : [])]);
  },
);

test("a Job reads how a person's account on a tool stands only in that person's own work; elsewhere, how the tool stands for the workspace", async () => {
  const s = await setup();
  const { context } = s;
  await call(router.agents.update, { ...s.clerk, id: s.agent.id, toolIds: [s.toolId], bundles: ["configure"] }, { context });
  const runId = await s.start();
  const job = { runId, ownerId: "pat", workspaceId: context.workspaceId, agentId: s.agent.id };
  /** What the Job is told by `tools_get` and by `tools_list`, once each. */
  const told = async () => {
    const [one, all] = [await callPlatformTool(context, job, "tools_get", { id: s.toolId }), await callPlatformTool(context, job, "tools_list", {})];
    if (!one.ok || !all.ok) throw new Error("refused");
    return [one.output, (all.output as { id: string }[]).find((t) => t.id === s.toolId)].map((view) => {
      const { mine, oauthStatus, signIn } = view as Record<string, unknown>;
      return { mine, oauthStatus, signIn };
    });
  };
  const twice = <T>(view: T) => [view, view];
  const mine = (status: string) => ({ status, error: null });
  expect(await told()).toEqual(twice({ mine: null, oauthStatus: "authorize", signIn: "needed" }));
  await s.signIn("pat");
  expect(await told()).toEqual(twice({ mine: mine("connected"), oauthStatus: "connected", signIn: "connected" }));
  // Its schedule's owner is Pat: whatever becomes of Pat's account, it is told the same.
  const workspace = twice({ mine: undefined, oauthStatus: "connected", signIn: "connected" });
  await s.change({ conversationId: null, trigger: { type: "schedule", scheduledFor: at }, cause: { kind: "schedule", scheduledFor: at, depth: 0 } }, runId);
  expect(await told()).toEqual(workspace);
  await context.db.update(toolSignIns).set({ oauthStatus: "reauthorize" });
  expect(await told()).toEqual(workspace);
  await context.db.delete(toolSignIns);
  expect(await told()).toEqual(workspace);
  // Nor in Pat's conversation, once shared.
  await s.change({ conversationId: runId, trigger: { type: "manual" }, cause: { kind: "user", depth: 0 }, sharedAt: new Date() }, runId);
  expect(await told()).toEqual(workspace);
});

test("a consult from a conversation held in an AI app, which has no step, is in that conversation", async () => {
  const s = await setup();
  const { db, engine } = s.context;
  const host = await s.start();
  await s.change({ trigger: HOST, shareVersion: 2 }, host);
  await db.delete(stepRuns).where(eq(stepRuns.runId, host));
  const [asker] = await db.select().from(runs).where(eq(runs.id, host));
  const consulted = await db.transaction((tx) =>
    engine.createJob(tx, {
      ownerId: "pat",
      agentId: s.agent.id,
      cause: { kind: "consult", questionId: "q", jobId: host, depth: 1 },
      firing: { type: "consult", questionId: "q", outputs: {} },
      rootId: asker!.rootId!,
    }),
  );
  const [made] = await db.select().from(runs).where(eq(runs.id, consulted));
  expect(made!.conversationId).toBe(host);
  expect((await jobStepOf(db, consulted)).shareVersion).toBe(2);
  await s.signIn("pat");
  expect(await s.sites.endpoint(consulted)).toContain("echoed");
  expect(s.accounts()).toEqual(["pat"]);
});
